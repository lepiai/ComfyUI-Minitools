"""
Lepi Audio Trim —— 音频片段裁剪 + 时长输出

纯张量操作，不依赖 ffmpeg。直接吃 ComfyUI 原生 AUDIO dict：
    {"waveform": Tensor[B, C, N], "sample_rate": int}
"""

import torch

CATEGORY = "MiniTools/Audio"


class LepiAudioTrim:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "audio": ("AUDIO",),
                "start_second": ("FLOAT", {
                    "default": 0.0,
                    "min": 0.0,
                    "step": 0.1,
                    "tooltip": "从第几秒开始截取（相对音频开头）",
                }),
                "duration": ("FLOAT", {
                    "default": 0.0,
                    "min": 0.0,
                    "step": 0.1,
                    "tooltip": "截取多少秒；0 = 一直截到音频结尾",
                }),
            }
        }

    RETURN_TYPES = ("AUDIO", "FLOAT", "FLOAT")
    RETURN_NAMES = ("audio", "clip_duration", "source_duration")
    FUNCTION = "trim"
    CATEGORY = CATEGORY

    def trim(self, audio, start_second=0.0, duration=0.0):
        if not isinstance(audio, dict) or "waveform" not in audio:
            raise ValueError("LepiAudioTrim: 输入不是有效的 AUDIO 数据")

        waveform = audio["waveform"]
        sample_rate = int(audio.get("sample_rate", 0))
        if sample_rate <= 0:
            raise ValueError("LepiAudioTrim: sample_rate 无效")

        if not isinstance(waveform, torch.Tensor):
            waveform = torch.as_tensor(waveform)

        # waveform 标准形状 [B, C, N]，用 ... 兼容 [C, N] 等非标准维度
        total_samples = waveform.shape[-1]
        source_duration = total_samples / float(sample_rate)

        start_sample = min(int(round(max(start_second, 0.0) * sample_rate)), total_samples)

        if duration > 0:
            end_sample = min(start_sample + int(round(duration * sample_rate)), total_samples)
        else:
            end_sample = total_samples

        clipped = waveform[..., start_sample:end_sample].contiguous()

        # 保留 AUDIO dict 里可能存在的其他元数据
        audio_out = dict(audio)
        audio_out["waveform"] = clipped
        audio_out["sample_rate"] = sample_rate

        clip_duration = (end_sample - start_sample) / float(sample_rate)

        if clip_duration <= 0:
            print("[LepiAudioTrim] 警告：截取范围为空，输出 0 秒音频")

        return (audio_out, round(clip_duration, 4), round(source_duration, 4))
