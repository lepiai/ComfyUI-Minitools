"""
MiniMax H3 Studio Plus v2：潜空间续接（latent continuation）。

与 Plus 的区别只在续接参考的来源：
- Plus：上一段经 VAE Decode 成像素帧 -> prev_video_frames(IMAGE) -> 内部重新 vae.encode。
- Plus v2：直接吃上一段 KSampler 输出的 AV LATENT -> prev_latent，取尾部 latent 切片，
  以 MiniMax H3 原生 keyframe conditioning（minimax_keyframes）注入，跳过一次 VAE 解码/编码往返。

实现边界：
- 只是在节点层把“上一段尾部 latent”作为 keyframe cond 注入当前段的 frame 0。
  真正的“把目标 latent 前缀替换成上一段 latent + noise mask/噪声斜坡、只去噪剩余帧”
  需要在采样阶段保持前缀不被去噪，节点层无法完成（没有自定义采样器/采样期回调），
  因此本节点不提供该分支，也不会静默降级。
- 像素路径完全复用 Plus：未连接 prev_latent 时原样委托给 MiniMaxH3StudioPlus.run。
"""

import logging

import node_helpers
from comfy.ldm.minimax.model import FRAME_PER_TOKEN

from .minimax_h3_prompt import MiniMaxH3StudioPlus, parse_h3_materials

logger = logging.getLogger("minimax_h3_plus_v2")

_AUDIO_LATENT_FPS = 40  # MiniMax H3 音频 latent 帧率（comfy_extras/nodes_minimax_h3.py）
_VIDEO_FPS = 24


class MiniMaxH3StudioPlusV2(MiniMaxH3StudioPlus):
    """Plus 的潜空间续接版：prev_latent 注入 + 原有像素路径回退。"""

    @classmethod
    def INPUT_TYPES(cls):
        types = super().INPUT_TYPES()
        # 追加在 optional 末尾：不改变既有控件索引，旧工作流按位置映射不受影响
        types["optional"]["prev_latent"] = (
            "LATENT",
            {"tooltip": "上一段 KSampler 输出的 AV latent（必须与当前段同分辨率）。"
                        "取其尾部 latent 帧作为 keyframe 条件锚定在本段 frame 0，"
                        "省去上一段的 VAE Decode→Encode 往返。连接后像素续接输入需断开。"},
        )
        types["optional"]["latent_tail_frames"] = (
            "INT",
            {"default": 1, "min": 1, "max": 32, "step": 1,
             "tooltip": "从上一段 latent 尾部取多少个 latent 帧作为续接锚定。"
                        "1 个 latent 帧约对应 1~4 个像素帧（首帧 1 帧、其后每帧 4 帧，24fps）；"
                        "取多帧会与上一段结尾产生重叠，拼接成片时需自行裁掉重叠部分。"},
        )
        return types

    RETURN_TYPES = ("CONDITIONING", "LATENT", "STRING")
    RETURN_NAMES = ("positive", "latent", "prompt")
    FUNCTION = "run"
    CATEGORY = "MiniTools"
    OUTPUT_NODE = False
    DESCRIPTION = """
    MiniMax H3 Studio Plus v2（潜空间续接版）
    未连接 prev_latent = 与 Plus 完全一致（像素续接/无续接）。
    连接 prev_latent 后：
    1. 直接取上一段 AV latent 的尾部 latent 帧（含音频 latent 尾部）
    2. 以 MiniMax H3 原生 keyframe 条件注入本段 frame 0（不经过 VAE Decode/Encode）
    3. 提示词追加“从上一段末尾无缝继续”的续接指令
    限制：本节点不做目标 latent 前缀替换 + 噪声遮罩（需自定义采样器）；多帧续接会产生重叠帧。
    """

    def _validate_and_slice(self, prev_latent, width, height, latent_tail_frames):
        samples = prev_latent.get("samples") if isinstance(prev_latent, dict) else None
        if samples is None or not getattr(samples, "is_nested", False):
            raise ValueError(
                "prev_latent 必须是 MiniMax H3 的 AV latent（NestedTensor：video + audio）。"
                "请连接上一段的 KSampler LATENT 输出，而不是普通图像模型的 latent。"
            )
        streams = samples.unbind()
        video = streams[0]
        if video.ndim != 5 or video.shape[1] != 24:
            raise ValueError(
                f"prev_latent 的视频流形状应为 [B,24,T,H,W]，实际为 {tuple(video.shape)}。"
            )

        latent_h, latent_w = height // 16, width // 16
        if video.shape[3] != latent_h or video.shape[4] != latent_w:
            raise ValueError(
                "prev_latent 与当前段分辨率不一致：上一段 latent 网格 "
                f"{video.shape[4]}x{video.shape[3]}（像素约 {video.shape[4] * 16}x{video.shape[3] * 16}），"
                f"当前段需要 {latent_w}x{latent_h}（{width}x{height}）。"
                "请让各段 width/height 保持一致，或改用像素续接分支。"
            )

        total_t = int(video.shape[2])
        k = int(latent_tail_frames)
        if k < 1:
            raise ValueError("latent_tail_frames 至少为 1。")
        if k > total_t:
            logger.warning(
                f"[H3 Studio Plus v2] latent_tail_frames={k} 超过上一段 latent 帧数 {total_t}，按 {total_t} 处理。"
            )
            k = total_t

        tail_video = video[:1, :, total_t - k:].contiguous()
        tail_audio = None
        audio = streams[1] if len(streams) > 1 else None
        if audio is not None:
            if audio.ndim != 4 or audio.shape[1] != 32:
                raise ValueError(
                    f"prev_latent 的音频流形状应为 [B,32,2,T]，实际为 {tuple(audio.shape)}。"
                )
            pixel_span = sum(FRAME_PER_TOKEN[i % 5] for i in range(total_t - k, total_t))
            total_audio_t = int(audio.shape[-1])
            tail_t = max(1, round(pixel_span / _VIDEO_FPS * _AUDIO_LATENT_FPS))
            if tail_t > total_audio_t:
                tail_t = total_audio_t
            if tail_t >= 1:
                tail_audio = audio[:1, :, :, total_audio_t - tail_t:].contiguous()

        keyframe = {"resolved_frame_index": 0, "latent": tail_video}
        if tail_audio is not None:
            keyframe["audio_latent"] = tail_audio

        pixel_span = sum(FRAME_PER_TOKEN[i % 5] for i in range(total_t - k, total_t))
        logger.info(
            f"[H3 Studio Plus v2] 潜空间续接: 上一段尾部 {k} 个 latent 帧"
            f"（约 {pixel_span} 像素帧 / {pixel_span / _VIDEO_FPS:.2f}s）"
            f"锚定到 frame 0；音频 latent 尾部 {'有' if tail_audio is not None else '无'}"
        )
        return keyframe, k, pixel_span

    def run(self, clip, vae, h3_materials, mode, style_preset, duration, width, height,
            output_language="English", audio_vae=None, ref_image_size="match", llm_config=None,
            prev_video_frames=None, prev_audio=None,
            prev_ref_seconds="中 · 1s（22帧）", prev_ref_scale="中 · 0.5（半面积）",
            user_prompt="", role_definitions="", prev_latent=None, latent_tail_frames=1):
        # 未连接 latent：完全沿用 Plus（像素续接/无续接），行为逐字节一致
        if prev_latent is None:
            return super().run(
                clip=clip, vae=vae, h3_materials=h3_materials, mode=mode,
                style_preset=style_preset, duration=duration, width=width, height=height,
                output_language=output_language, audio_vae=audio_vae,
                ref_image_size=ref_image_size, llm_config=llm_config,
                prev_video_frames=prev_video_frames, prev_audio=prev_audio,
                prev_ref_seconds=prev_ref_seconds, prev_ref_scale=prev_ref_scale,
                user_prompt=user_prompt, role_definitions=role_definitions,
            )

        # 两条续接路径互斥：同时连接会产生两套锚定/参考，语义不确定
        if prev_video_frames is not None or prev_audio is not None:
            raise ValueError(
                "prev_latent 与 prev_video_frames/prev_audio 互斥："
                "潜空间续接使用 prev_latent（上一段 KSampler 的 LATENT）；"
                "像素续接使用 prev_video_frames/prev_audio（上一段 VAE Decode 的 IMAGE/AUDIO）。"
            )

        keyframe, k, pixel_span = self._validate_and_slice(prev_latent, width, height, latent_tail_frames)

        # 提示词：在原有 prompt 末尾追加续接指令（LLM 走 Plus 的同一套管线/预设）
        base_prompt = (user_prompt or "").strip()
        if not base_prompt:
            base_prompt = (parse_h3_materials(h3_materials).get("prompt") or "").strip()
        note = (
            "CONTINUATION MODE (latent): this video continues from the previous segment. "
            f"The previous segment's final {k} latent frame(s) (~{pixel_span} pixel frames, 24fps) "
            "are provided as latent conditioning anchored at frame 0. Start from that exact visual/audio state "
            "and continue seamlessly; do not re-establish the scene from scratch."
        )
        composed_prompt = f"{base_prompt}\n\n{note}".strip() if base_prompt else note

        cond, latent, prompt = super().run(
            clip=clip, vae=vae, h3_materials=h3_materials, mode=mode,
            style_preset=style_preset, duration=duration, width=width, height=height,
            output_language=output_language, audio_vae=audio_vae,
            ref_image_size=ref_image_size, llm_config=llm_config,
            prev_video_frames=None, prev_audio=None,
            prev_ref_seconds=prev_ref_seconds, prev_ref_scale=prev_ref_scale,
            user_prompt=composed_prompt, role_definitions=role_definitions,
        )

        if not cond or not isinstance(cond[0][1], dict):
            raise RuntimeError("conditioning 结构异常，无法注入潜空间续接 keyframe。")
        keyframes = list(cond[0][1].get("minimax_keyframes", []))
        if any(kf.get("resolved_frame_index") == 0 for kf in keyframes):
            logger.warning(
                "[H3 Studio Plus v2] 当前 conditioning 已在 frame 0 有锚定（如 I2VA/FL2VA/L2VA 的首帧），"
                "再叠加潜空间续接会形成两套 frame 0 条件；建议首尾帧模式与 prev_latent 只选其一。"
            )
        keyframes.append(keyframe)
        cond = node_helpers.conditioning_set_values(cond, {"minimax_keyframes": keyframes})

        return (cond, latent, prompt)
