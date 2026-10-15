import {
  AppleOutlined,
  CaretRightOutlined,
  CloudUploadOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Image,
  Input,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  message,
} from "antd";
import type { TableProps } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";

import { isRealPlatform, platformClient } from "../platform/client";
import type {
  DeviceConnectionStatus,
  DeviceDiscoveryCandidate,
  DeviceProfile,
  IosDeviceSession,
} from "../types";
import { formatDate } from "../utils/format";

const connectionLabel: Record<DeviceConnectionStatus, string> = {
  online: "在线",
  offline: "离线",
  unauthorized: "未授权",
  unknown: "未知",
};

const connectionColor: Record<DeviceConnectionStatus, string> = {
  online: "success",
  offline: "error",
  unauthorized: "warning",
  unknown: "default",
};

const failureHint: Record<string, string> = {
  IOS_LAUNCH_UNTRUSTED: "设备端尚未确认开发者信任：请在 设置 → 通用 → VPN与设备管理 中确认后重试",
  IOS_INSTALL_SECURITY_AMBIGUOUS: "安装被系统安全策略拒绝：签名、权限或信任原因尚未确认，请查看会话证据",
  IOS_LAUNCH_SECURITY_AMBIGUOUS: "启动被系统安全策略拒绝：签名、权限或开发者信任原因尚未确认，请查看会话证据",
  IOS_SIGNATURE_INVALID: "签名或应用权限无效：请核查签名、描述文件和 Entitlements",
  IOS_LAUNCHD_FAILED: "launchd 启动失败：原因尚未确认，请查看会话证据并检查设备状态",
  IOS_DEVELOPER_MODE_DISABLED: "开发者模式未开启：设置 → 隐私与安全性 → 开发者模式（开启后需重启）",
  IOS_DEVICE_LOCKED: "设备当前锁定：请解锁并保持亮屏后重试",
  IOS_PAIRING_REJECTED: "配对未完成或已失效：请在 iPhone 上重新确认信任此电脑",
  IOS_DEVICE_NOT_FOUND: "设备不可达：检查 USB 连接和设备状态",
  IOS_APP_NOT_INSTALLED: "设备上没有这个应用：先安装 IPA",
  IOS_AFC_OBSERVATION_FAILED: "应用沙盒观察失败：未把目录读取失败当作空目录，请检查设备连接和应用容器",
  IOS_AFC_CLEANUP_FAILED: "应用沙盒清理失败：为避免复用旧结果，本次运行已停止",
  IOS_AFC_PUSH_FAILED: "测试视频传输失败：请检查设备连接和应用容器权限",
  IOS_AFC_PULL_FAILED: "测试输出回收失败：请检查设备连接和应用容器权限",
};

interface SessionDetail {
  syslog?: string
  syslogError?: string
}

/**
 * M1 iOS 设备接入 + M2 应用管理：发现、注册、安装 IPA、启动应用并采集
 * syslog/截图证据。任务级执行（跑视频、产物回收）在 M3 接入。
 */
export function IosDevicesSection() {
  const [devices, setDevices] = useState<DeviceProfile[]>([]);
  const [candidates, setCandidates] = useState<DeviceDiscoveryCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [registeringSerial, setRegisteringSerial] = useState<string>();
  const [error, setError] = useState<string>();

  const [selectedDeviceId, setSelectedDeviceId] = useState<string>();
  const ipaInputRef = useRef<HTMLInputElement>(null);
  const [ipaFile, setIpaFile] = useState<File>();
  const [installing, setInstalling] = useState(false);
  const [bundleId, setBundleId] = useState("");
  const [launching, setLaunching] = useState(false);
  const [sessions, setSessions] = useState<IosDeviceSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionDetails, setSessionDetails] = useState<Record<string, SessionDetail>>({});

  const selectedDevice = devices.find((device) => device.id === selectedDeviceId) ?? devices[0]

  const loadDevices = useCallback(async () => {
    setRefreshing(true);
    try {
      const found = await platformClient.listDevices("ios");
      setDevices(found);
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRefreshing(false);
      setLoading(false);
    }
  }, []);

  const loadSessions = useCallback(async (deviceId: string) => {
    setSessionsLoading(true);
    try {
      setSessions(await platformClient.listIosSessions(deviceId));
    } catch {
      setSessions([]);
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isRealPlatform) void loadDevices();
    else setLoading(false);
  }, [loadDevices]);

  useEffect(() => {
    if (selectedDevice) void loadSessions(selectedDevice.id);
    else setSessions([]);
  }, [selectedDevice?.id, loadSessions]);

  const scanDevices = useCallback(async () => {
    setScanning(true);
    try {
      const found = await platformClient.discoverDevices("ios");
      setCandidates(found);
      if (found.length === 0) message.info("未发现 USB 连接的 iPhone；请插线并在手机上信任此电脑");
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "iOS 设备扫描失败");
    } finally {
      setScanning(false);
    }
  }, []);

  const registerDevice = useCallback(async (serial: string) => {
    setRegisteringSerial(serial);
    try {
      await platformClient.registerDevice(serial, "ios");
      message.success("iPhone 已录入");
      setCandidates((current) => current.filter((candidate) => candidate.serial !== serial));
      await loadDevices();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "iPhone 录入失败");
    } finally {
      setRegisteringSerial(undefined);
    }
  }, [loadDevices]);

  const installApp = useCallback(async () => {
    if (!selectedDevice) return;
    if (!ipaFile) {
      message.warning("请先选择 IPA 文件");
      return;
    }
    setInstalling(true);
    try {
      const artifact = await platformClient.uploadArtifact(ipaFile, "ipa");
      if (artifact.packageName && !bundleId) setBundleId(artifact.packageName);
      const record = await platformClient.installIosApp(selectedDevice.id, artifact.id);
      if (record.status === "succeeded") {
        message.success(`IPA 安装成功${artifact.packageName ? `（${artifact.packageName}）` : ""}`);
      } else {
        message.error(`IPA 安装失败：${failureHint[record.failureCode ?? ''] ?? record.failureCode ?? '未知错误'}`)
      }
      await Promise.all([loadSessions(selectedDevice.id), loadDevices()]);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "IPA 安装失败");
    } finally {
      setInstalling(false);
      setIpaFile(undefined);
    }
  }, [selectedDevice, ipaFile, bundleId, loadSessions, loadDevices]);

  const launchApp = useCallback(async () => {
    if (!selectedDevice) return;
    if (!bundleId.trim()) {
      message.warning("请先输入 Bundle ID（安装成功后会自动填入）");
      return;
    }
    setLaunching(true);
    try {
      const record = await platformClient.launchIosApp(selectedDevice.id, bundleId.trim());
      if (record.status === "succeeded") {
        message.success(`应用已启动${record.pid ? `（pid ${record.pid}）` : ""}，证据采集中`)
      } else {
        message.error(`启动失败：${failureHint[record.failureCode ?? ''] ?? record.failureCode ?? '未知错误'}`)
      }
      await loadSessions(selectedDevice.id);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "应用启动失败");
    } finally {
      setLaunching(false);
    }
  }, [selectedDevice, bundleId, loadSessions]);

  const loadSessionSyslog = useCallback(async (session: IosDeviceSession) => {
    if (!selectedDevice || sessionDetails[session.sessionId]) return
    try {
      const response = await fetch(platformClient.iosEvidenceUrl(selectedDevice.id, session.sessionId, 'syslog.txt'))
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const text = await response.text()
      setSessionDetails((current) => ({ ...current, [session.sessionId]: { syslog: text || '（无匹配日志行）' } }))
    } catch (cause) {
      setSessionDetails((current) => ({
        ...current,
        [session.sessionId]: { syslogError: cause instanceof Error ? cause.message : String(cause) },
      }))
    }
  }, [selectedDevice, sessionDetails])

  const deviceColumns: TableProps<DeviceProfile>["columns"] = [
    { title: "设备名", dataIndex: "name" },
    { title: "型号", dataIndex: "model" },
    { title: "系统", dataIndex: "osVersion" },
    {
      title: "UDID",
      dataIndex: "serial",
      render: (serial: string) => <Typography.Text code copyable>{serial}</Typography.Text>,
    },
    {
      title: "状态",
      dataIndex: "overallConnectionStatus",
      render: (status: DeviceConnectionStatus = "unknown") => (
        <Tag color={connectionColor[status]}>{connectionLabel[status]}</Tag>
      ),
    },
    {
      title: "录入时间",
      dataIndex: "registeredAt",
      render: (value?: string) => (value ? formatDate(value) : "—"),
    },
  ];

  const candidateColumns: TableProps<DeviceDiscoveryCandidate>["columns"] = [
    { title: "设备名", dataIndex: "name" },
    { title: "型号", dataIndex: "model" },
    { title: "iOS 版本", dataIndex: "iosVersion" },
    {
      title: "UDID",
      dataIndex: "serial",
      render: (serial: string) => <Typography.Text code copyable>{serial}</Typography.Text>,
    },
    {
      title: "操作",
      render: (_, candidate) =>
        candidate.registeredDeviceId ? (
          <Tag>已录入</Tag>
        ) : (
          <Button
            size="small"
            type="primary"
            loading={registeringSerial === candidate.serial}
            onClick={() => void registerDevice(candidate.serial)}
          >
            录入
          </Button>
        ),
    },
  ];

  const sessionColumns: TableProps<IosDeviceSession>["columns"] = [
    {
      title: "时间",
      dataIndex: "sessionId",
      render: (sessionId: string) => sessionId.split('-').slice(0, 3).join(' ').replace(/T/, ' ') || sessionId,
    },
    {
      title: "操作",
      dataIndex: "operation",
      render: (operation: IosDeviceSession["operation"]) =>
        operation === "install" ? <Tag>安装</Tag> : operation === "launch" ? <Tag color="processing">启动</Tag> : <Tag>未知</Tag>,
    },
    { title: "Bundle ID", dataIndex: "bundleId", render: (value?: string) => value ?? "—" },
    {
      title: "状态",
      dataIndex: "status",
      render: (status: IosDeviceSession["status"], record) =>
        status === "succeeded" ? (
          <Tag color="success">成功</Tag>
        ) : (
          <Tag color="error">{record.failureCode ?? "失败"}</Tag>
        ),
    },
    {
      title: "证据",
      render: (_, record) => (
        <Space size={4} wrap>
          {typeof record.syslogLines === "number" ? <Tag>{record.syslogLines} 行日志</Tag> : null}
          {record.screenshotCaptured ? <Tag color="blue">截图</Tag> : null}
        </Space>
      ),
    },
  ]

  return (
    <Space direction="vertical" size={16} className="device-tab-content">
      <Alert
        showIcon
        type="info"
        message="iPhone 通过数据线接入宿主 Mac（M1 发现录入 / M2 安装启动与证据采集）"
        description="首次连接需在手机上点「信任此电脑」并开启开发者模式；任务级执行（跑视频、产物回收）将在 M3 开放。"
      />
      {error ? (
        <Alert showIcon type="error" message="iOS 设备列表加载失败" description={error} />
      ) : null}
      <Card
        className="page-card"
        title={(
          <Space>
            <AppleOutlined />
            已录入 iPhone
          </Space>
        )}
        bordered={false}
        extra={(
          <Space>
            <Button icon={<ReloadOutlined />} loading={refreshing} onClick={() => void loadDevices()} disabled={!isRealPlatform}>
              刷新
            </Button>
            <Button type="primary" icon={<SearchOutlined />} loading={scanning} onClick={() => void scanDevices()} disabled={!isRealPlatform}>
              扫描 USB iPhone
            </Button>
          </Space>
        )}
      >
        <Table
          rowKey="id"
          loading={loading}
          columns={deviceColumns}
          dataSource={devices}
          pagination={devices.length > 8 ? { pageSize: 8 } : false}
        />
      </Card>
      {candidates.length > 0 ? (
        <Card title="扫描结果" bordered={false}>
          <Table rowKey="serial" loading={scanning} columns={candidateColumns} dataSource={candidates} pagination={false} />
        </Card>
      ) : null}

      <Card
        title="应用管理（安装 / 启动 / 证据）"
        bordered={false}
        extra={(
          <Button
            icon={<ReloadOutlined />}
            loading={sessionsLoading}
            disabled={!selectedDevice}
            onClick={() => selectedDevice && void loadSessions(selectedDevice.id)}
          >
            刷新记录
          </Button>
        )}
      >
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
          <Space wrap>
            <Select
              style={{ minWidth: 220 }}
              placeholder="选择 iPhone"
              value={selectedDevice?.id}
              onChange={setSelectedDeviceId}
              options={devices.map((device) => ({
                value: device.id,
                label: `${device.name}（${device.model ?? device.serial}）`,
              }))}
              disabled={devices.length === 0}
            />
            <input
              ref={ipaInputRef}
              type="file"
              accept=".ipa"
              style={{ display: "none" }}
              disabled={!selectedDevice || installing}
              onChange={(event) => {
                const file = event.target.files?.[0]
                if (file && !file.name.toLowerCase().endsWith('.ipa')) {
                  message.error('仅支持 .ipa 安装包')
                  return
                }
                setIpaFile(file)
              }}
            />
            <Button
              icon={<CloudUploadOutlined />}
              disabled={!selectedDevice || installing}
              onClick={() => ipaInputRef.current?.click()}
            >
              {ipaFile ? ipaFile.name : "选择 IPA 文件"}
            </Button>
            <Button
              type="primary"
              icon={<CloudUploadOutlined />}
              loading={installing}
              disabled={!selectedDevice}
              onClick={() => void installApp()}
            >
              安装到设备
            </Button>
          </Space>
          <Space wrap>
            <Input
              style={{ minWidth: 320 }}
              placeholder="Bundle ID（安装成功后自动填入）"
              value={bundleId}
              onChange={(event) => setBundleId(event.target.value)}
              disabled={!selectedDevice}
            />
            <Button
              type="primary"
              icon={<CaretRightOutlined />}
              loading={launching}
              disabled={!selectedDevice}
              onClick={() => void launchApp()}
            >
              启动应用
            </Button>
          </Space>
          <Table
            rowKey="sessionId"
            loading={sessionsLoading}
            columns={sessionColumns}
            dataSource={sessions}
            pagination={false}
            expandable={{
              expandedRowRender: (record) => (
                <Descriptions column={2} size="small" bordered>
                  <Descriptions.Item label="会话">{record.sessionId}</Descriptions.Item>
                  <Descriptions.Item label="状态">
                    {record.status === 'succeeded' ? '成功' : `失败（${record.failureCode ?? '未知'}）`}
                  </Descriptions.Item>
                  {record.pid ? <Descriptions.Item label="PID">{record.pid}</Descriptions.Item> : null}
                  {typeof record.syslogLines === 'number' ? (
                    <Descriptions.Item label="syslog">
                      {record.syslogLines} 行{record.syslogTruncated ? '（已截断）' : ''}
                    </Descriptions.Item>
                  ) : null}
                  {record.failureCode ? (
                    <Descriptions.Item label="失败说明" span={2}>
                      {failureHint[record.failureCode] ?? record.failureCode}
                    </Descriptions.Item>
                  ) : null}
                  {record.operation === 'launch' && record.screenshotCaptured && selectedDevice ? (
                    <Descriptions.Item label="截图" span={2}>
                      <Image
                        width={200}
                        src={platformClient.iosEvidenceUrl(selectedDevice.id, record.sessionId, 'screenshot.png')}
                        fallback="data:image/gif;base64,R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs="
                      />
                    </Descriptions.Item>
                  ) : null}
                  {record.operation === 'launch' ? (
                    <Descriptions.Item label="syslog 内容" span={2}>
                      <Button
                        size="small"
                        onClick={() => void loadSessionSyslog(record)}
                        disabled={!selectedDevice}
                      >
                        加载日志
                      </Button>
                      {sessionDetails[record.sessionId]?.syslog !== undefined ? (
                        <pre className="ios-syslog-preview">{sessionDetails[record.sessionId]?.syslog}</pre>
                      ) : null}
                      {sessionDetails[record.sessionId]?.syslogError ? (
                        <Typography.Text type="danger">加载失败：{sessionDetails[record.sessionId]?.syslogError}</Typography.Text>
                      ) : null}
                    </Descriptions.Item>
                  ) : null}
                </Descriptions>
              ),
            }}
          />
        </Space>
      </Card>
    </Space>
  );
}
