import os
import json
import torch
import numpy as np
import whisper
from pathlib import Path

CATEGORY = "MiniTools/Audio"
_MODEL_CACHE = {}

# 和EdgeTTS一致：自定义下载根目录，pt文件放这里
BASE_ASR_DIR = Path(__file__).parent.parent.parent / "models" / "asr"
BASE_ASR_DIR.mkdir(parents=True, exist_ok=True)

MODEL_LIST = [
    "tiny",
    "base",
    "small",
    "medium"
]

_CHINESE_MODES = ["简体中文", "繁体中文", "原文（不转换）"]
_CONVERTERS = {}

def _convert_chinese(text, mode):
    """繁简转换；未安装 opencc-python-reimplemented 时跳过（不影响主流程）。"""
    config = {"简体中文": "t2s", "繁体中文": "s2t"}.get(mode)
    if not config or not text:
        return text
    if config not in _CONVERTERS:
        try:
            import opencc
            _CONVERTERS[config] = opencc.OpenCC(config)
        except Exception:
            print("[LepiWhisperSTT] 未安装 opencc-python-reimplemented，已跳过繁简转换。")
            _CONVERTERS[config] = None
    converter = _CONVERTERS[config]
    return text if converter is None else converter.convert(text)


class LepiWhisperSTT:
    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "audio": ("AUDIO",),
                "model_size": (MODEL_LIST, {"default": "small"}),
                "language": (["zh", "en", "auto"], {"default": "zh"}),
                "device": (["cuda", "cpu"], {"default": "cuda"}),
                "keep_in_vram": ("BOOLEAN", {"default": True, "label_on": "常驻显存", "label_off": "用完卸载"}),
            },
            "optional": {
                "start_second": ("FLOAT", {"default": 0.0, "min": 0.0, "step": 0.1}),
                "clip_duration": ("FLOAT", {"default": 10.0, "min": 0.1, "step": 0.1}),
                "chinese_output": (_CHINESE_MODES, {"default": "简体中文"}),
            }
        }
    RETURN_TYPES = ("STRING", "AUDIO", "STRING")
    RETURN_NAMES = ("transcript_text", "audio_out", "segments_json")
    FUNCTION = "transcribe"

    def transcribe(self, audio, model_size, language, device, keep_in_vram, start_second=0.0, clip_duration=10.0, chinese_output="简体中文"):
        waveform = audio["waveform"]
        sample_rate = audio["sample_rate"]

        waveform = waveform.squeeze(0)
        if waveform.shape[0] > 1:
            waveform = torch.mean(waveform, dim=0, keepdim=True)

        start_sample = int(start_second * sample_rate)
        end_sample = int((start_second + clip_duration) * sample_rate)
        waveform = waveform[:, start_sample:end_sample]

        if sample_rate != 16000:
            import torchaudio.transforms as T
            resampler = T.Resample(orig_freq=sample_rate, new_freq=16000).to(waveform.device)
            waveform_16k = resampler(waveform)
        else:
            waveform_16k = waveform

        audio_np = waveform_16k.squeeze(0).cpu().float().numpy()

        cache_key = f"{model_size}|{device}"
        if cache_key not in _MODEL_CACHE:
            try:
                # ✅ 和EdgeTTS源码完全一致写法
                model = whisper.load_model(
                    name=model_size,
                    device=device,
                    download_root=str(BASE_ASR_DIR)
                )
            except Exception as e:
                return (f"[ERR]加载模型失败：{str(e)}", audio, "{}")
            _MODEL_CACHE[cache_key] = model
        model = _MODEL_CACHE[cache_key]

        transcribe_options = {
            "language": None if language == "auto" else language,
            "task": "transcribe",
            "beam_size": 5,
            "best_of": 5,
            "temperature": 0.0,
        }
        # 解码阶段先引导一次，减少繁体输出；auto 模式下不注入，避免干扰语言检测
        if language == "zh" and chinese_output in ("简体中文", "繁体中文"):
            ex = "请用简体中文转写。" if chinese_output == "简体中文" else "请用繁体中文转写。"
            transcribe_options["initial_prompt"] = "以下是一段普通话语音内容，" + ex

        result = model.transcribe(audio_np, **transcribe_options)
        text = _convert_chinese(result["text"].strip(), chinese_output)

        segments = []
        for seg in result["segments"]:
            seg = dict(seg)
            if "text" in seg:
                seg["text"] = _convert_chinese(seg["text"], chinese_output)
            segments.append(seg)
        seg_json = json.dumps(segments, ensure_ascii=False, indent=2)

        new_wave = waveform.unsqueeze(0)
        audio_out = {"waveform": new_wave, "sample_rate": sample_rate}

        if not keep_in_vram and cache_key in _MODEL_CACHE:
            del _MODEL_CACHE[cache_key]
            import gc
            gc.collect()
            if device == "cuda":
                torch.cuda.empty_cache()

        return (text, audio_out, seg_json)
