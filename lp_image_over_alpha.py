import torch
import numpy as np
from PIL import Image
import torch.nn.functional as F
from typing import Tuple
import math

# 关键参数最大值限制（根据常见图像尺寸设置，避免过度操作导致尺寸异常）
MAX_EXPANSION = 20  # 最大扩展/收缩像素
MAX_FEATHER = 20    # 最大羽化像素
MAX_RESIZE = 1024   # 最大缩放尺寸


class ImageOverlayAdvanced:
    def __init__(self):
        pass

    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "background": ("IMAGE",),
                "overlay": ("IMAGE",),
                "x_offset": ("INT", {"default": 0, "min": -4096, "max": 4096, "step": 1}),
                "y_offset": ("INT", {"default": 0, "min": -4096, "max": 4096, "step": 1}),
                "scale": ("FLOAT", {"default": 1.0, "min": 0.01, "max": 10.0, "step": 0.01}),
                "rotation": ("FLOAT", {"default": 0.0, "min": -180.0, "max": 180.0, "step": 0.1}),
                "opacity": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01}),
                "keep_aspect": (["true", "false"], {"default": "true"}),
                "centered": (["false", "true"], {"default": "false"}),
            },
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("Composited_Image",)
    FUNCTION = "overlay_image"
    CATEGORY = "Image/Compositing"

    def overlay_image(self, background, overlay, x_offset, y_offset, scale, rotation, opacity, keep_aspect, centered):
        # Convert tensors to numpy
        if isinstance(background, torch.Tensor):
            background = background.cpu().numpy()
        if isinstance(overlay, torch.Tensor):
            overlay = overlay.cpu().numpy()

        bg = np.clip(background[0], 0, 1)
        ov = np.clip(overlay[0], 0, 1)

        # Ensure overlay has alpha
        if ov.shape[-1] == 3:
            alpha = np.ones((*ov.shape[:2], 1))
            ov = np.concatenate([ov, alpha], axis=-1)

        # Convert overlay to PIL image
        ov_img = Image.fromarray((ov * 255).astype(np.uint8), mode="RGBA")

        # --- Apply scaling ---
        ow, oh = ov_img.size
        if keep_aspect == "true":
            nw, nh = int(ow * scale), int(oh * scale)
        else:
            nw, nh = int(ow * scale), int(oh * scale)
        ov_img = ov_img.resize((nw, nh), Image.LANCZOS)

        # --- Apply rotation (around center) ---
        if rotation != 0:
            ov_img = ov_img.rotate(rotation, expand=True, resample=Image.BICUBIC)

        # --- Apply opacity ---
        if opacity < 1.0:
            alpha = ov_img.split()[-1]
            alpha = np.array(alpha, dtype=np.float32) * opacity
            alpha = Image.fromarray(np.clip(alpha, 0, 255).astype(np.uint8))
            ov_img.putalpha(alpha)

        # Convert background to RGBA
        bg_img = Image.fromarray((bg * 255).astype(np.uint8), mode="RGB").convert("RGBA")
        bw, bh = bg_img.size
        ow2, oh2 = ov_img.size

        # --- Compute placement ---
        if centered == "true":
            x_offset = (bw - ow2) // 2 + x_offset
            y_offset = (bh - oh2) // 2 + y_offset

        # Paste with alpha blending
        tmp = Image.new("RGBA", bg_img.size, (0, 0, 0, 0))
        tmp.paste(ov_img, (x_offset, y_offset), ov_img)
        composite = Image.alpha_composite(bg_img, tmp)

        # Convert back to torch tensor (RGB only)
        result = np.array(composite.convert("RGB")).astype(np.float32) / 255.0
        result = torch.from_numpy(result).unsqueeze(0)

        return (result,)


# 遮罩抠图
class CutoutWithMaskAd:
    def __init__(self):
        pass

    @classmethod
    def INPUT_TYPES(cls) -> dict:
        return {
            "required": {
                "image": ("IMAGE",),
                "mask": ("MASK",),
                "invert_mask": (["no", "yes"], {"default": "no", "tooltip": "反转遮罩"}),
                "crop_to_mask": (["yes", "no"], {"default": "no", "tooltip": "裁剪至遮罩区域"}),
                # 滑块参数：限制最大值，避免过度操作
                "mask_expansion": ("INT", {
                    "default": 0, 
                    "min": -MAX_EXPANSION, "max": MAX_EXPANSION, "step": 1,
                    "tooltip": f"遮罩扩展(正数)/收缩(负数)，范围: {-MAX_EXPANSION}~{MAX_EXPANSION}"
                }),
                "edge_feather": ("INT", {
                    "default": 0, 
                    "min": 0, "max": MAX_FEATHER, "step": 1,
                    "tooltip": f"边缘羽化像素，范围: 0~{MAX_FEATHER}"
                }),
                "resize_side": (["none", "width", "height"], {"default": "none", "tooltip": "按边缩放"}),
                "resize_size": ("INT", {
                    "default": 512, 
                    "min": 16, "max": MAX_RESIZE, "step": 1,
                    "tooltip": f"目标尺寸，范围: 16~{MAX_RESIZE}"
                }),
            }
        }

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "cutout"
    CATEGORY = "Matting"
    DESCRIPTION = "遮罩抠图，带透明背景输出，适用于手动精细化抠图，也可以加入自动抠图（但准确率低于手动）-乐皮ai"

    def cutout(self, 
               image: torch.Tensor, 
               mask: torch.Tensor, 
               invert_mask: str = "no",
               crop_to_mask: str = "yes",
               mask_expansion: int = 0,
               edge_feather: int = 0,
               resize_side: str = "none",
               resize_size: int = 512
               ) -> Tuple[torch.Tensor]:
        # --------------------------
        # 1. 基础维度处理与尺寸记录
        # --------------------------
        original_ndim = image.ndim
        if original_ndim == 3:
            image = image.unsqueeze(0)  # (1, H, W, C)
            mask = mask.unsqueeze(0)    # (1, H, W)
        B, H_img, W_img, C_img = image.shape  # 图像原始尺寸
        B_mask, H_mask, W_mask = mask.shape

        # 确保批量尺寸一致
        assert B == B_mask, f"图像批量 {B} 与遮罩批量 {B_mask} 不匹配"

        # --------------------------
        # 2. 图像转RGBA，遮罩预处理
        # --------------------------
        # 转为RGBA统一处理
        image_rgba = self.tensor2rgba(image)  # (B, H_img, W_img, 4)

        # 遮罩基础处理
        mask = torch.clamp(mask, 0.0, 1.0)
        if invert_mask == "yes":
            mask = 1.0 - mask

        # --------------------------
        # 3. 遮罩边缘调节（限制在图像范围内）
        # --------------------------
        # 边缘扩展/收缩（限制核大小，避免过度操作）
        kernel_size = min(abs(mask_expansion), MAX_EXPANSION)
        if kernel_size > 0:
            operation = "dilate" if mask_expansion > 0 else "erode"
            mask = self.mask_morphology(mask, operation, kernel_size)
            # 强制遮罩不超出图像范围（核心修复：避免扩展后超出原图尺寸）
            mask = mask[:, :H_img, :W_img]  # 裁剪超出部分

        # 边缘羽化（限制模糊范围）
        if edge_feather > 0:
            sigma = min(edge_feather, MAX_FEATHER) / 3.0
            mask = self.gaussian_blur(mask, sigma)

        mask = torch.clamp(mask, 0.0, 1.0)

        # --------------------------
        # 4. 遮罩与图像尺寸强制匹配
        # --------------------------
        if (H_mask, W_mask) != (H_img, W_img):
            # 强制插值到图像尺寸（确保尺寸完全一致）
            mask = F.interpolate(
                mask.unsqueeze(1),  # (B, 1, H_mask, W_mask)
                size=(H_img, W_img),  # 目标尺寸严格等于图像尺寸
                mode='bilinear',
                align_corners=False
            ).squeeze(1)  # (B, H_img, W_img)

        # --------------------------
        # 5. 应用遮罩（核心抠图）
        # --------------------------
        alpha_mask = torch.ones((B, H_img, W_img, 4), device=image_rgba.device)
        alpha_mask[..., 3] = mask  # Alpha通道 = 处理后的遮罩
        masked_image = image_rgba * alpha_mask  # (B, H_img, W_img, 4)

        # --------------------------
        # 6. 裁剪至遮罩边界框（确保尺寸有效）
        # --------------------------
        if crop_to_mask == "yes":
            boxes = self.masks_to_boxes(mask, W_img, H_img)  # 边界框限制在图像内
            mask_flat = mask.reshape(B, -1)
            is_empty = ~torch.gt(torch.max(mask_flat, dim=1).values, 0.0)

            cropped_list = []
            for i in range(B):
                if is_empty[i]:
                    # 空遮罩返回1x1透明图像（避免尺寸混乱）
                    cropped = torch.zeros((1, 1, 1, 4), device=masked_image.device)
                else:
                    xmin, ymin = int(boxes[i,0].item()), int(boxes[i,1].item())
                    xmax, ymax = int(boxes[i,2].item()), int(boxes[i,3].item())
                    # 强制裁剪范围有效（避免xmax=xmin或ymax=ymin）
                    xmax = min(xmax, W_img - 1)
                    ymax = min(ymax, H_img - 1)
                    xmin = max(xmin, 0)
                    ymin = max(ymin, 0)
                    xmax = max(xmax, xmin + 1)  # 确保宽度至少为1
                    ymax = max(ymax, ymin + 1)  # 确保高度至少为1
                    # 裁剪并添加到列表
                    cropped = masked_image[i, ymin:ymax, xmin:xmax, :].unsqueeze(0)
                cropped_list.append(cropped)
            processed_image = torch.cat(cropped_list, dim=0)
        else:
            processed_image = masked_image

        # --------------------------
        # 7. 按边缩放（强制尺寸匹配）
        # --------------------------
        if resize_side != "none":
            # 限制缩放尺寸不超过最大值
            resize_size = min(resize_size, MAX_RESIZE)
            B_proc, H_proc, W_proc, _ = processed_image.shape
            resized_list = []

            for i in range(B_proc):
                img = processed_image[i].unsqueeze(0)  # (1, H, W, 4)
                h, w = img.shape[1], img.shape[2]

                # 计算缩放后尺寸（确保为整数且不小于16）
                if resize_side == "width":
                    scale = resize_size / w
                    new_h = max(16, min(MAX_RESIZE, int(h * scale)))
                    new_w = resize_size
                else:  # height
                    scale = resize_size / h
                    new_h = resize_size
                    new_w = max(16, min(MAX_RESIZE, int(w * scale)))

                # 强制缩放至目标尺寸（确保尺寸一致）
                resized = F.interpolate(
                    img.permute(0, 3, 1, 2),  # (1, 4, H, W)
                    size=(new_h, new_w),  # 目标尺寸明确
                    mode='bicubic',
                    align_corners=False
                ).permute(0, 2, 3, 1).squeeze(0)  # (new_h, new_w, 4)
                resized_list.append(resized.unsqueeze(0))  # 恢复批量维度

            processed_image = torch.cat(resized_list, dim=0)

        # --------------------------
        # 8. 恢复原始格式
        # --------------------------
        if original_ndim == 3:
            processed_image = processed_image.squeeze(0)

        # 根据原始通道返回对应格式
        if C_img == 1:
            return (processed_image[..., 0].unsqueeze(-1),)
        elif C_img == 3 and torch.min(processed_image[..., 3]) == 1.0:
            return (self.tensor2rgb(processed_image),)
        else:
            return (processed_image,)

    # --------------------------
    # 内部工具函数
    # --------------------------
    def tensor2rgba(self, tensor: torch.Tensor) -> torch.Tensor:
        """转换为RGBA格式"""
        if tensor.ndim == 3:
            tensor = tensor.unsqueeze(0)
        B, H, W, C = tensor.shape
        if C == 1:
            rgb = tensor.repeat(1, 1, 1, 3)
            alpha = torch.ones((B, H, W, 1), device=tensor.device)
            return torch.cat([rgb, alpha], dim=-1)
        elif C == 3:
            alpha = torch.ones((B, H, W, 1), device=tensor.device)
            return torch.cat([tensor, alpha], dim=-1)
        return tensor  # 4通道直接返回

    def tensor2rgb(self, tensor: torch.Tensor) -> torch.Tensor:
        """从RGBA提取RGB"""
        return tensor[..., :3] if tensor.shape[-1] == 4 else tensor

    def masks_to_boxes(self, masks: torch.Tensor, max_w: int, max_h: int) -> torch.Tensor:
        """计算边界框并限制在图像范围内"""
        B, H, W = masks.shape
        boxes = torch.zeros((B, 4), device=masks.device)
        for i in range(B):
            coords = torch.nonzero(masks[i])
            if coords.numel() == 0:
                boxes[i] = torch.tensor([0, 0, 0, 0], device=masks.device)
                continue
            ymin, xmin = coords.min(dim=0)[0]
            ymax, xmax = coords.max(dim=0)[0]
            # 强制限制在图像尺寸内
            xmin = torch.clamp(xmin, 0, max_w - 1)
            ymin = torch.clamp(ymin, 0, max_h - 1)
            xmax = torch.clamp(xmax, xmin, max_w - 1)
            ymax = torch.clamp(ymax, ymin, max_h - 1)
            boxes[i] = torch.tensor([xmin, ymin, xmax, ymax], device=masks.device)
        return boxes

    def mask_morphology(self, mask: torch.Tensor, operation: str, kernel_size: int) -> torch.Tensor:
        """形态学操作（膨胀/腐蚀）"""
        B, H, W = mask.shape
        kernel = torch.ones((kernel_size, kernel_size), device=mask.device)
        kernel = kernel.unsqueeze(0).unsqueeze(0)  # (1,1,k,k)
        padding = kernel_size // 2

        if operation == "dilate":
            return F.conv2d(mask.unsqueeze(1), kernel, padding=padding).squeeze(1)
        else:  # erode
            inverted = 1.0 - mask
            eroded = F.conv2d(inverted.unsqueeze(1), kernel, padding=padding).squeeze(1)
            return 1.0 - eroded

    def gaussian_blur(self, mask: torch.Tensor, sigma: float) -> torch.Tensor:
        """高斯模糊实现羽化"""
        if sigma <= 0:
            return mask
        B, H, W = mask.shape
        device = mask.device
        kernel_size = int(math.ceil(sigma * 6))
        kernel_size = kernel_size if kernel_size % 2 == 1 else kernel_size + 1
        kernel_size = max(kernel_size, 3)

        x = torch.linspace(-(kernel_size//2), kernel_size//2, kernel_size, device=device)
        gaussian = torch.exp(-(x**2)/(2*sigma**2))
        gaussian /= gaussian.sum()
        kernel = gaussian.unsqueeze(0) * gaussian.unsqueeze(1)
        kernel = kernel.unsqueeze(0).unsqueeze(0)

        return F.conv2d(
            mask.unsqueeze(1), kernel, padding=kernel_size//2
        ).squeeze(1).clamp(0, 1)