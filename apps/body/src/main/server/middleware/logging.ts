import { Express, Request, Response, NextFunction } from 'express'
import { apiLogger } from '../utils/logger'

export const setupLogging = (app: Express) => {
  app.use((req: Request, res: Response, next: NextFunction) => {
    const startTime = Date.now()
    res.once('finish', () => {
      apiLogger.log({
        type: 'server',
        method: req.method,
        url: req.originalUrl,
        statusCode: res.statusCode,
        startTime,
        endTime: Date.now(),
      })
    })
    next()
  })
}
