import type { FastifyInstance, FastifyReply } from 'fastify'
import { disabledIosDemoImportCatalog, IosDemoImportRequestError, parseIosDemoVideoImport,
  type IosPlatformDemoVideoImportService } from '../ios/platform-demo-video-import.js'

/** Mounted behind the existing loopback guard. No phone I/O from GET/refresh. */
export function registerIosDemoVideoImportRoutes(app: FastifyInstance, service?: IosPlatformDemoVideoImportService) {
  const endpoint = (reply: FastifyReply, action: () => unknown) => {
    reply.header('Cache-Control', 'no-store')
    try { return action() } catch (error) {
      if (error instanceof IosDemoImportRequestError) return reply.code(error.statusCode).send({ code: error.code, message: error.message })
      app.log.error(error, 'iOS 独立文件导入请求异常')
      return reply.code(503).send({ code: 'IOS_DEMO_IMPORT_SERVICE_FAILED', message: '导入服务异常，请查询原记录，不要重复上传。' })
    }
  }
  app.get('/api/ios/demo-video-imports/catalog', (_request, reply) => endpoint(reply, () => service?.catalog() ?? disabledIosDemoImportCatalog()))
  app.get('/api/ios/demo-video-imports', (_request, reply) => endpoint(reply, () => service?.list() ?? []))
  app.get<{ Params: { id: string } }>('/api/ios/demo-video-imports/:id', (request, reply) => endpoint(reply, () => {
    if (!service) throw new IosDemoImportRequestError('IOS_DEMO_IMPORT_HOST_NOT_CONFIGURED', '可信文件导入 Host 尚未配置。', 503)
    return service.get(request.params.id)
  }))
  app.post('/api/ios/demo-video-imports', { bodyLimit: 1024 }, (request, reply) => endpoint(reply, () => {
    const body = parseIosDemoVideoImport(request.body)
    if (!service) throw new IosDemoImportRequestError('IOS_DEMO_IMPORT_HOST_NOT_CONFIGURED', '可信文件导入 Host 尚未配置；不能据此启动手机操作。', 503)
    return reply.code(202).send(service.request(body))
  }))
}
