# comfyui-minitools
comfyui小工具集，避免节点冗余，看有没时间持续更新吧~

安装方法：

git clone命令克隆本项目，然后用 ComfyUI 自带的 Python 执行 `python -m pip install -r requirements.txt` 安装依赖（Whisper ASR、抠图/去背景等节点需要额外依赖）。

1、color2rgb 用于配合[comfyui layer style](https://github.com/chflame163/ComfyUI_LayerStyle)中颜色选择器节点，转换成RGB，且分别输出R、G、B值
![image](https://github.com/vxinhao/comfyui-minitools/assets/50534209/87b18e32-b7f8-4c5a-a4d5-f8166943e68e)

2、promptsTranslateEN 提示词翻译节点，将输入的内容转换成英文，用的百度翻译api，所以需要实现准备好appid（可在百度翻译官方免费申请）
节点演示：
![image](https://github.com/vxinhao/comfyui-minitool/assets/50534209/d3f08259-a2ef-4b0b-85df-fb5ef9f32e01)

3、RGB or HEX Convert to DEC 将十六进制颜色码和RBG转换成十进制
![image](https://github.com/user-attachments/assets/92b7a954-3c91-44d0-aa21-6eecea840aad)

4、CropTransparentEdges 按透明区域裁剪
![微信截图_20250522224212](https://github.com/user-attachments/assets/22ad3e94-2ce2-425d-996d-43098dd04b8a)

5、ImageToMaskWithAlpha 将图片转换成带有alpha通道的遮罩
![微信截图_20250522223903](https://github.com/user-attachments/assets/e0244459-bf0e-44dd-8cac-f35ea527bdcc)

6、NumericSlider数字滑块，包含浮点数和整数
![微信截图_20250522223929](https://github.com/user-attachments/assets/08de6738-945b-4c56-9747-cc829d047124)

7、PromptOptimizer 基于字节Bernini官方仓库中提示词增强优化而来,适用于提示词反推和优化、扩写([官方演示](https://bernini-ai.github.io/#overview))

支持单图反推：可用于出图、出视频、首尾帧视频、视频编辑

多图反推：多图、视频反推，用于出视频、首尾帧视频、视频编辑

反推内容会自动根据Bernini官方提示词预设模板完成补全和优化，也就是说不只是用于Bernini，可以完全独立出来作为一个提示词生成器来用。
节点依赖阿里百炼大模型api，默认使用的是多模态模型，如果想节约token，可以分纯文本大模型和带有VL标识的视觉模型或多模态大模型，[点这里可注册阿里云百炼](https://www.aliyun.com/benefit/client/cross?userCode=8ue56lcb)后创建apikey，就可以免费获得不同模型100万token使用额度
<img width="1674" height="1056" alt="image" src="https://github.com/user-attachments/assets/10a13d69-81df-437d-af6d-cfa7e74a57b3" />

8、Minimax H3 Studio 海螺H3工作台
利用这个节点只用一套工作流完成文生视频、图生视频（含首尾帧）、全能参考；支持所有兼容openai api协议的接口，包括但不限于本地ollama和阿里百炼api。
支持在提示词输入框中输入@调用上传的图片，支持点击图片自动填入图片名到提示词。
在不适用llm接口的情况下，可以直接当作提示词编辑器离线使用，不走api来跑视频。
<img width="858" height="756" alt="image" src="https://github.com/user-attachments/assets/a597e3fb-457d-4122-9958-eac93ff00f27" />

9、image layer editor图层分层编辑，刚开始是用来支持Qwen-Image-Layered模型（原生支持生成带透明图层的图片分层）的，发现还有其他用途。
本节点支持qwen image 2.1透明图层的编辑，结合扩展节点能与其他图片合成，支持合成图片以及输出分层图片（带rgba）
<img width="1760" height="849" alt="image" src="https://github.com/user-attachments/assets/40090ec2-9588-4666-a25e-7ec0269a9e58" />

