// realtimeLog.ts
// 旧版日志入口：具体实现已经统一迁移到 logger.ts
// 这里保留转发，避免其他文件继续从本文件引用时找不到方法

export { logInfo, logWarn, logError } from './logger'
