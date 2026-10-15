import { Navigate, Route, Routes } from 'react-router-dom'

import { AppLayout } from './layouts/AppLayout'
import { CreateTaskPage } from './pages/CreateTaskPage'
import { DevicesPage } from './pages/DevicesPage'
import { ExecutionPage } from './pages/ExecutionPage'
import { IosCreateRunPage } from './pages/IosCreateRunPage'
import { IosDevicesPage } from './pages/IosDevicesPage'
import { LegacyExecutionPage, LegacyRoutePage } from './pages/LegacyRoutePage'
import { OverviewPage } from './pages/OverviewPage'
import { PlatformRunPage } from './pages/PlatformRunPage'
import { ReportListPage } from './pages/ReportListPage'
import { ReportPage } from './pages/ReportPage'
import { TaskListPage } from './pages/TaskListPage'
import { NotFoundPage, UnavailablePage } from './pages/UnavailablePage'
import './styles.css'

export default function App() {
  return <Routes><Route element={<AppLayout />}>
    <Route path="/" element={<OverviewPage />} />
    <Route path="/android/runs" element={<PlatformRunPage platform="android" />} />
    <Route path="/android/runs/new" element={<CreateTaskPage key="android" fixedPlatform="android" />} />
    <Route path="/android/history" element={<TaskListPage key="android-history" platform="android" />} />
    <Route path="/android/runs/:id" element={<ExecutionPage key="android-run" expectedPlatform="android" />} />
    <Route path="/ios/runs" element={<PlatformRunPage platform="ios" />} />
    <Route path="/ios/runs/new" element={<IosCreateRunPage />} />
    <Route path="/ios/history" element={<TaskListPage key="ios-history" platform="ios" />} />
    <Route path="/ios/runs/:id" element={<ExecutionPage key="ios-run" expectedPlatform="ios" />} />
    <Route path="/resources/apps" element={<UnavailablePage title="应用安装包" reason="资源目录与复用能力尚未接入；Android 新建页暂沿用原有上传方式。IPA 上传须先完成安全修复。" />} />
    <Route path="/resources/videos" element={<UnavailablePage title="测试视频" reason="视频资源目录、引用关系与安全删除契约待实现；现有任务的视频仍可在详情追溯。" />} />
    <Route path="/resources/sdks" element={<UnavailablePage title="SDK 与资源包" reason="待接入版本、哈希及受控模板兼容性校验；不接受签名私钥或任意资源执行。" />} />
    <Route path="/resources/templates" element={<UnavailablePage title="工程模板与测试方案" reason="可信模板登记与版本化测试方案尚未接入，不开放任意 Xcode 工程执行。" />} />
    <Route path="/devices/android" element={<DevicesPage />} />
    <Route path="/devices/ios" element={<IosDevicesPage />} />
    <Route path="/reports" element={<ReportListPage />} />
    <Route path="/reports/:id" element={<ReportPage />} />
    <Route path="/settings" element={<UnavailablePage title="平台设置" reason="执行环境和保留策略尚未开放配置读写；本页不提供破坏性清理或签名材料上传。" />} />
    <Route path="/tasks" element={<LegacyRoutePage entry="tasks" />} />
    <Route path="/create" element={<LegacyRoutePage entry="create" />} />
    <Route path="/devices" element={<LegacyRoutePage entry="devices" />} />
    <Route path="/execution/:id" element={<LegacyExecutionPage />} />
    <Route path="/platform/ios" element={<Navigate to="/ios/runs" replace />} />
    <Route path="/platform/android" element={<Navigate to="/android/runs" replace />} />
    <Route path="*" element={<NotFoundPage />} />
  </Route></Routes>
}
