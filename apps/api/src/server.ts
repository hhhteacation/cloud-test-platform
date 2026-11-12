import { acquirePlatformMaintenanceLock, type PlatformMaintenanceLease } from './maintenance/platform-maintenance-lock.js';
import { loadConfiguredDemoImportHost } from './ios/demo-video-import-host-config.js';
import path from 'node:path';
import { IosDeviceFence } from './execution/ios-device-fence.js';
import { IosPlatformDemoVideoImportService, type IosDemoVideoImportHostOptions } from './ios/platform-demo-video-import.js';
import { registerIosDemoVideoImportRoutes } from './routes/ios-demo-video-import-routes.js';
import { IosPlatformBuildService } from "./ios/platform-build.js";
import { IosSignedBuildService } from "./ios/signed-build.js";
import { videoStabilizerUnsignedBuildPolicy } from "./ios/templates/video-stabilizer-build-policy.js";
import multipart from "@fastify/multipart";
import Fastify from "fastify";

import { AdbWorker } from "./adb.js";
import { ArtifactService } from "./artifacts.js";
import { config as defaultConfig, type AppConfig } from "./config.js";
import { PlatformDatabase } from "./database.js";
import { AndroidAdbDeviceProvider } from "./devices/android-adb-provider.js";
import { AdbTrackDevicesWatcher } from "./devices/adb-track-devices-watcher.js";
import { DeviceRegistryService } from "./devices/device-registry.js";
import { IosLibimobiledeviceProvider } from "./devices/ios-device-provider.js";
import {
  ManagedObservationAdoptionGate,
  runManagedObservationCycle,
} from "./devices/managed-observation-adoption-gate.js";
import { registerLocalAccessGuard } from "./local-access.js";
import { hasValidMultipartBoundary } from "./multipart-boundary.js";
import { MediaIntegrityChecker } from "./media-integrity.js";
import { MediaPreviewService } from './media-preview.js';
import { BoundedProcessRunner } from "./process.js";
import { DeviceQueueManager } from "./queue.js";
import { EndpointResolvingWorker } from "./execution/endpoint-resolving-worker.js";
import { IosRunWorker } from "./execution/ios-run-worker.js";
import { PlatformDispatchWorker } from "./execution/platform-dispatch-worker.js";
import { registerArtifactRoutes } from "./routes/artifact-routes.js";
import { registerDeviceRoutes } from "./routes/device-routes.js";
import { registerEvidenceRoutes } from "./routes/evidence-routes.js";
import { registerIosDeviceRoutes } from "./routes/ios-device-routes.js";
import { registerSystemRoutes } from "./routes/system-routes.js";
import { registerTaskDeletionRoute } from "./routes/task-deletion-route.js";
import { IosPlatformDeviceCheckService } from './ios/platform-device-check.js';
import { checkIosDeviceReadiness } from './ios/device-readiness.js';
import { registerIosTaskDeviceCheckRoutes } from './routes/ios-task-device-check-routes.js';
import { IosXcodePreparationService } from "./ios/xcode-preparations.js";
import type { IosXcodeRunWorker } from './execution/ios-xcode-run-worker.js';
import { IosXcodeCatalogService } from "./ios/xcode-catalog.js";
import { videoStabilizerTemplate } from "./ios/templates/video-stabilizer-v1.js";
import { registerIosXcodeRoutes } from "./routes/ios-xcode-routes.js";
import { IosPlatformTaskPromotionService } from './ios/platform-task-promotion.js';
import { registerTaskRoutes } from "./routes/task-routes.js";
import { assertRuntimeReady } from "./runtime-preflight.js";
import { TaskDeletionService } from "./task-deletion.js";
import { TaskService } from "./tasks/task-service.js";

export interface BuildServerOptions {
  config?: AppConfig;
  /** 仅用于不具备真实 Android/FFmpeg 工具的自动化测试。生产启动不得关闭。 */
  skipPreflight?: boolean;
  /** Explicit production composition seam; omitted means fail-closed. */
  iosXcodeRunWorker?: IosXcodeRunWorker;
  /** Trusted composition override only. Reviewed config is explicit opt-in; schema/recovery must
   * be explicitly provisioned first. Uses the same configured physical fence. */
  iosDemoVideoImportHost?: Omit<IosDemoVideoImportHostOptions, 'db' | 'runner' | 'fence' | 'artifactsRoot'>;
}

/** Composition Root：只负责创建对象、连接 Module、注册路由和生命周期。 */
export async function buildServer(options: BuildServerOptions = {}) {
  const config = options.config ?? defaultConfig;
  const maintenance = await acquirePlatformMaintenanceLock(config.databasePath, 'server');
  let databaseTouched = false;
  try {
    return await buildServerWhileOwned(options, config, maintenance, () => { databaseTouched = true; });
  } catch (error) {
    // Before DB/operations start it is safe to release. After that, a failed
    // initialization may have spawned work: retain the blocker for review.
    if (!databaseTouched) await maintenance.release();
    throw error;
  }
}

async function buildServerWhileOwned(options: BuildServerOptions, config: AppConfig, maintenance: PlatformMaintenanceLease, databaseWillOpen: () => void) {
  if (options.iosDemoVideoImportHost && config.iosDemoVideoImport) throw new Error('IOS_DEMO_IMPORT_HOST_CONFIG_CONFLICT');
  const demoImportHost = options.iosDemoVideoImportHost ?? await loadConfiguredDemoImportHost(config);
  const processRunner = new BoundedProcessRunner({
    maxOutputBytes: config.maxProcessOutputBytes,
    killGraceMs: config.processKillGraceMs,
  });
  if (!options.skipPreflight) await assertRuntimeReady(config, processRunner);

  databaseWillOpen();
  const database = new PlatformDatabase({
    databasePath: config.databasePath,
    deviceSerial: config.deviceSerial,
  });
  let demoVideoImports: IosPlatformDemoVideoImportService | undefined;
  try {
    if (demoImportHost) demoVideoImports = new IosPlatformDemoVideoImportService({
      ...demoImportHost, db: database.db, runner: processRunner,
      onFailure: (error, importId) => app.log.error({ err: error, importId }, 'iOS 视频导入执行失败'),
      artifactsRoot: config.artifactsDir,
      fence: new IosDeviceFence(config.iosXcodeDeviceFenceDir ?? path.join(config.dataDir, 'ios-device-fences')),
    });
  } catch (error) { database.close(); throw error; }
  const androidDeviceProvider = new AndroidAdbDeviceProvider(
    config.adbPath,
    (command, args, runOptions) => processRunner.run(command, args, runOptions),
  );
  const iosDeviceProvider = new IosLibimobiledeviceProvider(
    "idevice_id",
    "ideviceinfo",
    (command, args, runOptions) => processRunner.run(command, args, runOptions),
  );
  const deviceRegistry = new DeviceRegistryService(database, [
    androidDeviceProvider,
    iosDeviceProvider,
  ], {
    connectionOperationDeadlineMs: config.attemptRecoveryDeadlineMs,
    managedObservationAdoptionEnabled: config.managedObservationAdoptionEnabled,
    managedObservationAdoptionDeviceIds: config.managedObservationAdoptionDeviceIds ?? [],
  });
  const mediaIntegrityChecker = new MediaIntegrityChecker({
    runner: processRunner,
    config,
  });
  const mediaPreview = MediaPreviewService.fromConfig(config, processRunner);
  const adbWorker = new AdbWorker(
    database,
    mediaIntegrityChecker,
    config,
    processRunner,
    async (job, recovery) => {
      if (recovery.signal.aborted) return undefined;
      const task = database.getTask(job.taskId);
      if (!task || task.status === "cancelled") return undefined;
      const endpoint = await deviceRegistry.resolveExecutionEndpoint(
        job.deviceId,
        task.connectionMode ?? "auto",
        { signal: recovery.signal },
      );
      if (recovery.signal.aborted) return undefined;
      const assigned = database.assignDeviceRunEndpoint(job, {
        endpointId: endpoint.id,
        connectionKind: endpoint.kind,
        adbSerial: endpoint.adbSerial,
      });
      return assigned
        ? database.getDeviceRunExecution(job.taskId, job.runId)
        : undefined;
    },
    (evidence) => {
      deviceRegistry.recordAdbCommandHealthEvidence(evidence);
    },
  );
  const endpointResolvingWorker = new EndpointResolvingWorker(
    database,
    deviceRegistry,
    adbWorker,
    config.endpointResolutionDeadlineMs,
  );
  const iosRunWorker = new IosRunWorker(
    database,
    mediaIntegrityChecker,
    config,
    processRunner,
  );
  const dispatchWorker = new PlatformDispatchWorker(
    database,
    endpointResolvingWorker,
    iosRunWorker,
    options.iosXcodeRunWorker,
  );
  const queue = new DeviceQueueManager(database, dispatchWorker);
  const artifactService = new ArtifactService(database, {
    config,
    processRunner,
  });
  const taskService = new TaskService(database, deviceRegistry, queue, config);
  const taskDeletionService = new TaskDeletionService(database, {
    tasksDir: config.tasksDir,
    artifactsDir: config.artifactsDir,
    trashDir: config.trashDir,
  });

  const app = Fastify({
    logger: true,
    bodyLimit: Math.max(config.maxApkBytes, config.maxVideoBytes),
  });
  const trackDevicesWatcher = new AdbTrackDevicesWatcher(config.adbPath, {
    onObservation: (observation) => {
      deviceRegistry.observeTrackedNetworkTransport(observation);
    },
    onFailure: (failure) =>
      app.log.warn({ failure }, "adb track-devices 观察进程异常"),
  });
  const managedGateConfigLoadedAt = new Date().toISOString();
  const managedObservationAdoptionGate = new ManagedObservationAdoptionGate({
    enabled: config.managedObservationAdoptionEnabled,
    deviceIds: [...(config.managedObservationAdoptionDeviceIds ?? [])],
    reconcile: (maxParallel, deviceIds) =>
      deviceRegistry.reconcileManagedNetworkObservations(
        maxParallel,
        deviceIds,
      ),
  });

  await app.register(multipart, {
    limits: {
      files: 1,
      fileSize: Math.max(config.maxApkBytes, config.maxVideoBytes),
      fields: 5,
    },
  });
  registerLocalAccessGuard(app);
  app.addHook('onRequest', async (request, reply) => {
    if (!hasValidMultipartBoundary(request.headers['content-type'])) {
      return reply.code(400).send({
        code: 'INVALID_MULTIPART_BOUNDARY',
        message: '上传请求的 boundary 不合法',
      });
    }
  });
  app.log.info(
    {
      effectiveEnabled: config.managedObservationAdoptionEnabled,
      allowedDeviceIds: config.managedObservationAdoptionDeviceIds ?? [],
      gateMode: config.managedObservationAdoptionEnabled
        ? (config.managedObservationAdoptionDeviceIds ?? []).length
          ? "allowlist"
          : "fail_closed_empty_allowlist"
        : "disabled",
      configLoadedAt: managedGateConfigLoadedAt,
    },
    "Managed 联网自动化 Gate 配置已加载",
  );
  registerSystemRoutes(app, deviceRegistry);
  registerDeviceRoutes(app, deviceRegistry, {
    getManagedObservationAdoptionStatus: () => ({
      ...managedObservationAdoptionGate.snapshot(),
      configLoadedAt: managedGateConfigLoadedAt,
    }),
  });
  registerArtifactRoutes(app, database, artifactService, mediaPreview);
  registerIosDemoVideoImportRoutes(app, demoVideoImports);
  registerIosDeviceRoutes(app, { database, config, runner: processRunner });
  const taskDeviceChecks = new IosPlatformDeviceCheckService(database.iosTaskDeviceChecks,
    (target, signal) => checkIosDeviceReadiness(target, processRunner, signal));
  registerIosTaskDeviceCheckRoutes(app, taskDeviceChecks);
  const xcodeCatalog = new IosXcodeCatalogService(config, database, [videoStabilizerTemplate]);
  const platformBuilds = new IosPlatformBuildService(database.iosXcodeBuilds, database.iosXcodePreparations,
    config.iosPlatformSignedBuild ? new IosSignedBuildService(config.iosPlatformSignedBuild, videoStabilizerUnsignedBuildPolicy, database.iosXcodePreparations, xcodeCatalog, processRunner) : undefined);
  const taskPromotions = new IosPlatformTaskPromotionService(database.iosXcodeTaskPromotions, database.iosXcodeBuilds, config.iosPlatformSignedBuild?.buildsRoot);
  registerIosXcodeRoutes(app, xcodeCatalog, new IosXcodePreparationService(xcodeCatalog, database.iosXcodePreparations, platformBuilds, taskPromotions), platformBuilds, taskPromotions);
  registerTaskRoutes(app, taskService);
  registerTaskDeletionRoute(app, taskDeletionService);
  registerEvidenceRoutes(app, database, config, mediaPreview);

  const orphanDirectories = await artifactService.reportOrphans();
  if (orphanDirectories.length) {
    app.log.warn(
      { orphanDirectories },
      "发现未登记 Artifact 目录；Phase 0 仅报告，不自动删除",
    );
  }

  let networkReconciliation: Promise<unknown> | undefined;
  const networkReconciliationTimer = setInterval(() => {
    // Managed adoption and Endpoint self-healing share one safety gate.
    // When the feature is disabled, do not even start the recovery loop; a
    // non-empty allowlist must never accidentally turn recovery back on.
    if (!config.managedObservationAdoptionEnabled) return;
    if (networkReconciliation) return;
    networkReconciliation = deviceRegistry
      .reconcileManagedNetworkEndpoints(
        3,
        config.managedObservationAdoptionDeviceIds ?? [],
      )
      .catch((error: unknown) =>
        app.log.error({ error }, "Managed 联网 Endpoint 对账失败"),
      )
      .finally(() => {
        networkReconciliation = undefined;
      });
  }, 30_000);
  networkReconciliationTimer.unref();

  let shadowDiscovery: Promise<unknown> | undefined;
  const shadowDiscoveryTimer = setInterval(() => {
    if (deviceRegistry.isShadowDiscoveryEnabled()) trackDevicesWatcher.start();
    else void trackDevicesWatcher.stop();
    if (shadowDiscovery) return;
    shadowDiscovery = runManagedObservationCycle({
      refreshObservations: () =>
        deviceRegistry.refreshShadowNetworkObservations(),
      adoptionGate: managedObservationAdoptionGate,
      onDiscoveryError: (error) =>
        app.log.error({ error }, "Shadow 联网 Endpoint 发现失败"),
      onAdoptionError: (error) =>
        app.log.error({ error }, "Managed Observation 自动采用失败"),
    }).finally(() => {
      shadowDiscovery = undefined;
    });
  }, 10_000);
  shadowDiscoveryTimer.unref();
  if (deviceRegistry.isShadowDiscoveryEnabled()) trackDevicesWatcher.start();

  queue.restore();
  app.addHook("onClose", async () => {
    const importsDrained = demoVideoImports?.close();
    clearInterval(networkReconciliationTimer);
    clearInterval(shadowDiscoveryTimer);
    await trackDevicesWatcher.stop();
    await deviceRegistry.shutdownConnections();
    await networkReconciliation;
    await shadowDiscovery;
    await managedObservationAdoptionGate.drain();
    queue.stopAccepting();
    const drained = await queue.shutdown(
      Math.max(config.processKillGraceMs * 2, 5_000),
    );
    if (!drained) app.log.error("队列在关闭时限内未完全清理，数据库将关闭");
    const buildsDrained = await platformBuilds.shutdown(Math.max(config.processKillGraceMs * 2, 5_000));
    if (!buildsDrained) app.log.error("iOS 构建未确认停止，保留阻断记录，禁止自动重跑");
    const probesDrained = await taskDeviceChecks.close(Math.max(config.processKillGraceMs * 2, 5_000));
    await importsDrained;
    database.close();
    if (drained && buildsDrained && probesDrained) await maintenance.release();
    else app.log.error("未确认后台操作退出，保留平台维护占用，禁止部署或自动接管");
  });

  return app;
}
