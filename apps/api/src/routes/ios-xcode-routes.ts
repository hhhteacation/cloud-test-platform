import type { IosPlatformTaskPromotionService } from '../ios/platform-task-promotion.js'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { IosXcodeCatalogService, XcodeConfigurationError } from '../ios/xcode-catalog.js'
import type { IosPlatformBuildService } from '../ios/platform-build.js'
import type { IosXcodePreparationService } from '../ios/xcode-preparations.js'

export function registerIosXcodeRoutes(app: FastifyInstance, catalog: IosXcodeCatalogService, preparations?: IosXcodePreparationService, builds?: IosPlatformBuildService, promotions?: IosPlatformTaskPromotionService) {
  app.get('/api/ios/xcode/catalog', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return catalog.catalog()
  })
  app.post('/api/ios/xcode/preflight', { bodyLimit: 16 * 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    try { return await catalog.preflight(request.body) } catch (error) {
      if (error instanceof XcodeConfigurationError) return reply.code(error.statusCode).send({ code: error.code, message: error.message })
      throw error
    }
  })
  if (!preparations) return
  const endpoint = (handler: () => unknown | Promise<unknown>, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store')
    return Promise.resolve().then(handler).catch(error => {
      if (error instanceof XcodeConfigurationError) return reply.code(error.statusCode).send({ code: error.code, message: error.message })
      throw error
    })
  }
  app.post('/api/ios/xcode/preparations', { bodyLimit: 16 * 1024 }, (request, reply) => endpoint(() => preparations.create(request.body), reply))
  app.get('/api/ios/xcode/preparations', (_request, reply) => endpoint(() => preparations.list(), reply))
  app.get<{ Params: { id: string } }>('/api/ios/xcode/preparations/:id', (request, reply) => endpoint(() => preparations.get(request.params.id), reply))
  if (promotions) {
    app.post<{ Params: { id: string; buildId: string } }>('/api/ios/xcode/preparations/:id/builds/:buildId/task', { bodyLimit: 1024 }, (request, reply) => endpoint(async () => {
      const task = await promotions.request(request.params.id, request.params.buildId, request.body)
      return reply.code(201).send(task)
    }, reply))
  }
  if (builds) {
    app.post<{ Params: { id: string } }>('/api/ios/xcode/preparations/:id/builds', { bodyLimit: 1024 }, (request, reply) => endpoint(() => {
      const record = builds.request(request.params.id, request.body)
      return reply.code(202).send(record)
    }, reply))
    app.get<{ Params: { id: string; buildId: string } }>('/api/ios/xcode/preparations/:id/builds/:buildId', (request, reply) => endpoint(() => builds.get(request.params.id, request.params.buildId), reply))
    app.post<{ Params: { id: string; buildId: string } }>('/api/ios/xcode/preparations/:id/builds/:buildId/cancel', { bodyLimit: 1024 }, (request, reply) => endpoint(() => {
      if (request.body !== undefined && (request.body === null || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length)) throw new XcodeConfigurationError('INVALID_IOS_BUILD_CANCEL', '取消构建不接受配置或授权参数。')
      return builds.cancel(request.params.id, request.params.buildId)
    }, reply))
  }
  app.post<{ Params: { id: string } }>('/api/ios/xcode/preparations/:id/cancel', { bodyLimit: 1024 }, (request, reply) => endpoint(() => {
    if (request.body !== undefined && (request.body === null || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length)) throw new XcodeConfigurationError('INVALID_IOS_PREPARATION_CANCEL', '取消操作不接受配置或授权参数。')
    return preparations.cancel(request.params.id)
  }, reply))
}
