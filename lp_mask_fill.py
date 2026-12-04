import torch
import cv2
import numpy as np
from sklearn.cluster import KMeans

class FillMaskHoles:
    """
    该节点用于填充遮罩(mask)中闭合的区域。
    当你在遮罩编辑器中画一个圈后，通过此节点可以输出将圈内部分完全填充的遮罩。
    """

    def __init__(self):
        pass

    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "mask": ("MASK",),
                "fill_strength": ("FLOAT", {
                    "default": 1.0,
                    "min": 0.0,
                    "max": 1.0,
                    "step": 0.01,
                    "display": "slider",
                }),
            },
        }

    RETURN_TYPES = ("MASK",)
    FUNCTION = "fill_mask"
    CATEGORY = "Mask/Utilities"

    def fill_mask(self, mask, fill_strength):
        # 确保输入是torch.Tensor，并转换为numpy格式
        if isinstance(mask, torch.Tensor):
            mask_np = mask.squeeze().cpu().numpy()
        else:
            mask_np = np.array(mask)

        # 将浮点遮罩 [0,1] 转为 8bit 灰度图
        mask_img = (mask_np * 255).astype(np.uint8)

        # 查找轮廓
        contours, _ = cv2.findContours(mask_img, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

        # 创建一个空白掩码
        filled_mask = np.zeros_like(mask_img)

        # 填充所有闭合区域
        cv2.drawContours(filled_mask, contours, -1, 255, thickness=cv2.FILLED)

        # 可选：融合原始与填充区域
        result = cv2.addWeighted(mask_img, 1 - fill_strength, filled_mask, fill_strength, 0)

        # 转回 [0,1] 范围并变回 torch.Tensor
        result = torch.from_numpy(result.astype(np.float32) / 255.0).unsqueeze(0)

        return (result,)


# 漫水填充算法抠图-仅针对纯色背景，与闭环元素分割
class SmartConnectedBGRemover:
    def __init__(self):
        pass

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE",),
                "tolerance": ("FLOAT", {
                    "default": 0.12,
                    "min": 0.0,
                    "max": 0.5,
                    "step": 0.01,
                    "display": "slider"
                }),
                "smooth_edges": (["enable", "disable"], {"default": "enable"}),
                "debug_mask": (["disable", "enable"], {"default": "disable"})
            }
        }

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "remove_bg"
    CATEGORY = "Image/Processing"

    def remove_bg(self, image, tolerance, smooth_edges, debug_mask):
        # Convert to numpy uint8
        img = (image.cpu().numpy() * 255).clip(0, 255).astype(np.uint8)
        if img.ndim == 4:
            img = img[0]
        if img.shape[-1] == 1:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGB)
        elif img.shape[-1] == 4:
            img = cv2.cvtColor(img, cv2.COLOR_RGBA2RGB)

        h, w, _ = img.shape

        # --- Step 1: 估计背景颜色 ---
        border = 5
        border_pixels = np.concatenate([
            img[:border, :, :].reshape(-1, 3),
            img[-border:, :, :].reshape(-1, 3),
            img[:, :border, :].reshape(-1, 3),
            img[:, -border:, :].reshape(-1, 3)
        ])
        bg_color = np.mean(border_pixels, axis=0)

        # --- Step 2: 计算颜色距离 ---
        diff = np.linalg.norm(img - bg_color, axis=2) / 255.0
        base_mask = (diff > tolerance).astype(np.uint8)

        # --- Step 3: 连通区域分析 ---
        inv_mask = 1 - base_mask  # 背景为1
        num_labels, labels = cv2.connectedComponents(inv_mask)

        # 生成背景区域mask：凡是与边缘连通的部分都视为背景
        bg_region = np.zeros_like(inv_mask, dtype=np.uint8)
        border_labels = np.unique(np.concatenate([
            labels[0, :], labels[-1, :], labels[:, 0], labels[:, -1]
        ]))
        for l in border_labels:
            bg_region[labels == l] = 1

        # --- Step 4: 主体mask ---
        final_mask = 1.0 - bg_region.astype(np.float32)

        # --- Step 5: 边缘平滑 ---
        if smooth_edges == "enable":
            final_mask = cv2.GaussianBlur(final_mask, (7, 7), 0)

        # --- Step 6: Debug输出 ---
        if debug_mask == "enable":
            mask_vis = np.dstack([final_mask, final_mask, final_mask])
            return (torch.from_numpy(mask_vis).unsqueeze(0).float(),)

        # --- Step 7: 生成透明图 ---
        rgba = np.dstack([img, (final_mask * 255).astype(np.uint8)])
        rgba = rgba.astype(np.float32) / 255.0
        return (torch.from_numpy(rgba).unsqueeze(0),)


# ------------------
class SmartUniversalBGRemover:
    def __init__(self):
        pass

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE",),
                "color_tolerance": ("FLOAT", {
                    "default": 0.12,
                    "min": 0.01,
                    "max": 0.5,
                    "step": 0.01,
                    "display": "slider"
                }),
                "smooth_edges": (["enable", "disable"], {"default": "enable"}),
                "debug_mask": (["disable", "enable"], {"default": "disable"})
            }
        }

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "remove_bg"
    CATEGORY = "Image/Processing"

    def remove_bg(self, image, color_tolerance, smooth_edges, debug_mask):
        img = (image.cpu().numpy() * 255).clip(0, 255).astype(np.uint8)
        if img.ndim == 4:
            img = img[0]
        if img.shape[-1] == 1:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGB)
        elif img.shape[-1] == 4:
            img = cv2.cvtColor(img, cv2.COLOR_RGBA2RGB)

        h, w, _ = img.shape

        # --- Step 1: 提取边缘像素并聚类获取背景主色 ---
        border = 5
        border_pixels = np.concatenate([
            img[:border, :, :].reshape(-1, 3),
            img[-border:, :, :].reshape(-1, 3),
            img[:, :border, :].reshape(-1, 3),
            img[:, -border:, :].reshape(-1, 3)
        ])
        kmeans = KMeans(n_clusters=2, n_init=3, random_state=42)
        kmeans.fit(border_pixels)
        cluster_centers = kmeans.cluster_centers_
        # 选择像素数量最多的聚类（主背景）
        bg_color = cluster_centers[np.argmax(np.bincount(kmeans.labels_))]

        # --- Step 2: 计算每个像素与背景色的差距 ---
        diff = np.linalg.norm(img - bg_color, axis=2) / 255.0
        base_mask = (diff > color_tolerance).astype(np.uint8)  # 主体为1，背景为0

        # --- Step 3: 连通区域分析（仅移除边缘相连背景） ---
        inv_mask = 1 - base_mask
        num_labels, labels = cv2.connectedComponents(inv_mask)
        bg_mask = np.zeros_like(inv_mask, dtype=np.uint8)
        border_labels = np.unique(np.concatenate([
            labels[0, :], labels[-1, :], labels[:, 0], labels[:, -1]
        ]))
        for l in border_labels:
            bg_mask[labels == l] = 1

        final_mask = 1.0 - bg_mask.astype(np.float32)

        if smooth_edges == "enable":
            final_mask = cv2.GaussianBlur(final_mask, (7, 7), 0)

        if debug_mask == "enable":
            mask_vis = np.dstack([final_mask, final_mask, final_mask])
            return (torch.from_numpy(mask_vis).unsqueeze(0).float(),)

        rgba = np.dstack([img, (final_mask * 255).astype(np.uint8)])
        rgba = rgba.astype(np.float32) / 255.0
        return (torch.from_numpy(rgba).unsqueeze(0),)