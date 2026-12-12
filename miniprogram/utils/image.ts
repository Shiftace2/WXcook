// image.ts
// 图片处理小工具：压缩与 Base64 读取
// 「智能入库」识别进货单和「炒菜机台」识别手写菜谱都要用到，所以抽出来复用

import { logWarn } from './realtimeLog'

// 压缩图片：quality 设为 60，既能明显减小体积，也能保证手写文字仍然清晰可辨
export function compressImage(src: string): Promise<string> {
  return new Promise((resolve) => {
    try {
      wx.compressImage({
        src: src,
        quality: 60,
        success: (res) => {
          resolve(res.tempFilePath)
        },
        fail: (error) => {
          // 部分机型可能不支持压缩：记录原因后退回原图，绝不中断识别流程
          console.warn('图片压缩失败，改用原图：', error)
          const errMsg = error && error.errMsg ? error.errMsg : '未知原因'
          logWarn('IMAGE_COMPRESS_FAIL', { errMsg: errMsg })
          resolve(src)
        },
      })
    } catch (error) {
      // 极少数机型调用压缩接口会直接抛异常，同样降级使用原图
      console.warn('调用压缩接口异常，改用原图：', error)
      const errMsg = error instanceof Error ? error.message : String(error)
      logWarn('IMAGE_COMPRESS_FAIL', { errMsg: errMsg })
      resolve(src)
    }
  })
}

// 以 base64 读取图片，并拼成视觉模型要求的 data:image/jpeg;base64,... 格式
export function readImageAsBase64(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath: filePath,
      encoding: 'base64',
      success: (res) => {
        // 指定 base64 编码后 data 一定是字符串，这里再转一次方便拼接
        resolve('data:image/jpeg;base64,' + String(res.data))
      },
      fail: (error) => {
        console.error('读取图片失败：', error)
        // 记录并带上原始 errMsg，真机上失败时可以直接看到具体原因
        const errMsg = error && error.errMsg ? error.errMsg : '未知原因'
        logWarn('IMAGE_READ_FAIL', { errMsg: errMsg })
        reject(new Error('读取图片失败，请重新选择图片（' + errMsg + '）'))
      },
    })
  })
}
