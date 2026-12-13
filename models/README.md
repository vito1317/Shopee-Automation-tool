# models/

## mobilenetv2-12-int8.onnx

包裹外觀播報用的包裝分類模型（紙箱／塑膠袋／信封袋），由 `vision/offscreen.html` 在本機以 onnxruntime-web（WASM）執行，照片不會送到任何外部服務。

| 項目 | 內容 |
| --- | --- |
| 來源 | [onnx/models](https://github.com/onnx/models) — `validated/vision/classification/mobilenet/model/mobilenetv2-12-int8.onnx` |
| 授權 | Apache License 2.0 |
| 大小 | 3,655,033 bytes |
| sha256 | `cc028fe6cae7bc11a4ff53cfc9b79c920e8be65ce33a904ec3e2a8f66d77f95f` |
| 輸入 | NCHW float32 `1x3x224x224`，ImageNet 正規化（mean 0.485/0.456/0.406，std 0.229/0.224/0.225） |
| 輸出 | 1000 類 ImageNet logits |

未經修改。更新模型時請一併更新上表的 sha256，並確認 `vision/parcel-vision.js` 的 `PACKAGING_GROUPS` 類別編號仍適用。

驗證：

```sh
shasum -a 256 models/mobilenetv2-12-int8.onnx
```
