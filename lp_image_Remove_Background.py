import numpy as np
import torch
from sklearn.cluster import KMeans
from scipy.ndimage import gaussian_filter

class RemoveSolidBackgroundV8:
    def __init__(self):
        pass

    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "image": ("IMAGE",),
                "tolerance": ("FLOAT", {
                    "default": 0.10,
                    "min": 0.0,
                    "max": 0.5,
                    "step": 0.01,
                    "display": "slider"
                }),
                "smooth": ("FLOAT", {
                    "default": 1.0,
                    "min": 0.0,
                    "max": 5.0,
                    "step": 0.1,
                    "display": "slider"
                }),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("Transparent_Image", "Background_Mask")
    FUNCTION = "remove_bg"
    CATEGORY = "Image/Background"

    def remove_bg(self, image, tolerance, smooth):
        # Convert Torch tensor to numpy
        if isinstance(image, torch.Tensor):
            image = image.cpu().numpy()
        if image.ndim == 4:
            image = image[0]  # (B,H,W,C)
        img = np.clip(image * 255.0, 0, 255).astype(np.uint8)

        # Ensure RGB
        if img.shape[-1] == 4:
            rgb = img[..., :3]
        else:
            rgb = img

        h, w, _ = rgb.shape
        flat = rgb.reshape(-1, 3)

        # --- Step 1: Detect main background color using KMeans ---
        kmeans = KMeans(n_clusters=2, n_init=3, random_state=42).fit(flat)
        centers = kmeans.cluster_centers_
        labels = kmeans.labels_.reshape(h, w)
        bg_cluster = 0 if np.sum(labels == 0) > np.sum(labels == 1) else 1
        bg_color = centers[bg_cluster]

        # --- Step 2: Compute color distance & generate soft alpha ---
        diff = np.linalg.norm(rgb - bg_color, axis=2)
        mask = (diff > (tolerance * 255)).astype(np.float32)
        if smooth > 0:
            mask = gaussian_filter(mask, sigma=smooth)
        mask = np.clip(mask, 0, 1)

        # --- Step 3: Build RGBA (V2 style soft transparency) ---
        alpha = (mask * 255).astype(np.uint8)
        rgba = np.dstack((rgb, alpha)) / 255.0

        # --- Step 4: Derive background mask directly from transparency ---
        # Transparent area = background
        background_mask = 1.0 - mask

        # --- Step 5: Convert back to torch tensors ---
        rgba_tensor = torch.from_numpy(rgba).float().unsqueeze(0)          # (1,H,W,4)
        bg_mask_tensor = torch.from_numpy(background_mask).float().unsqueeze(0)  # (1,H,W)

        return (rgba_tensor, bg_mask_tensor)



