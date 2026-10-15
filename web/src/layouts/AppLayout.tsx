import {
  AndroidOutlined,
  AppstoreOutlined,
  AppleOutlined,
  BarChartOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  CloudServerOutlined,
  ExclamationCircleFilled,
  FileSearchOutlined,
  LoadingOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  SettingOutlined,
} from '@ant-design/icons'
import { Avatar, Breadcrumb, Button, Drawer, Grid, Layout, Menu, Space, Tag, Typography } from 'antd'
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'

import { NAVIGATION, navigationContext } from '../navigation/platformNavigation'
import { platformRuntime } from '../platform/client'
import { createServiceHealthMonitor, SERVICE_HEALTH_LABELS, type ServiceHealth } from './serviceHealth'

const { Header, Sider, Content } = Layout

export function AppLayout() {
  const [collapsed, setCollapsed] = useState<boolean>()
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false)
  const screens = Grid.useBreakpoint()
  const location = useLocation()
  const navigate = useNavigate()
  const context = navigationContext(location.pathname)
  const pageTitle = context.breadcrumbs.join(' / ')
  const isMobile = screens.lg === false
  const effectiveCollapsed = !isMobile && (collapsed ?? screens.xl === false)

  useEffect(() => {
    setMobileNavigationOpen(false)
  }, [location.pathname])

  const navigateFromMobile = (path: string) => {
    setMobileNavigationOpen(false)
    navigate(path)
  }

  return (
    <Layout className="app-shell">
      {!isMobile && (
        <Sider width={236} collapsedWidth={80} collapsed={effectiveCollapsed} theme="light" className="app-sider">
          <Brand collapsed={effectiveCollapsed} />
          <SideNavigation pathname={location.pathname} onNavigate={navigate} />
          <SiderFooter collapsed={effectiveCollapsed} onNavigate={navigate} />
        </Sider>
      )}

      <Layout>
        <Header className="top-header">
          <Button
            type="text"
            className="navigation-trigger"
            aria-label={isMobile ? '打开主导航' : effectiveCollapsed ? '展开侧边栏' : '收起侧边栏'}
            icon={isMobile || effectiveCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            onClick={() => isMobile ? setMobileNavigationOpen(true) : setCollapsed(!effectiveCollapsed)}
          />
          {isMobile && <Brand collapsed={false} compact />}
          <TopContext title={pageTitle} />
          <UserArea />
        </Header>

        <Content className="main-content">
          <Breadcrumb items={[{ title: 'SDK 兼容测试平台' }, ...context.breadcrumbs.map((title) => ({ title }))]} />
          <Outlet />
        </Content>
      </Layout>

      <Drawer
        className="mobile-navigation-drawer"
        placement="left"
        width={280}
        open={mobileNavigationOpen}
        onClose={() => setMobileNavigationOpen(false)}
        styles={{ body: { padding: 0 } }}
        aria-label="主导航"
      >
        <div className="mobile-nav-content">
          <Brand collapsed={false} />
          <SideNavigation pathname={location.pathname} onNavigate={navigateFromMobile} />
          <SiderFooter collapsed={false} onNavigate={navigateFromMobile} />
        </div>
      </Drawer>
    </Layout>
  )
}

function Brand({ collapsed, compact = false }: { collapsed: boolean; compact?: boolean }) {
  return (
    <div className={`brand ${compact ? 'brand--compact' : ''}`} aria-label="SDK CloudTest">
      <div className="brand-mark" aria-hidden="true"><span /><span /><span /></div>
      {!collapsed && <span>SDK CloudTest</span>}
    </div>
  )
}

function SideNavigation({ pathname, onNavigate }: { pathname: string; onNavigate: (path: string) => void }) {
  const context = navigationContext(pathname)
  const [openKeys, setOpenKeys] = useState<string[]>(context.openKey ? [context.openKey] : [])
  useEffect(() => {
    if (context.openKey) setOpenKeys((current) => current.includes(context.openKey!) ? current : [...current, context.openKey!])
  }, [context.openKey])
  const icons: Record<string, ReactNode> = {
    '/': <BarChartOutlined />, android: <AndroidOutlined />, ios: <AppleOutlined />,
    resources: <AppstoreOutlined />, devices: <CloudServerOutlined />,
    '/reports': <FileSearchOutlined />, '/settings': <SettingOutlined />,
  }
  const items = NAVIGATION.map((item) => ({
    key: item.key, label: item.label, icon: icons[item.key],
    ...('children' in item ? { children: item.children.map((child) => ({ ...child })) } : {}),
  }))
  return <Menu aria-label="平台主导航" mode="inline" selectedKeys={context.selectedKey ? [context.selectedKey] : []}
    openKeys={openKeys} onOpenChange={setOpenKeys} items={items}
    onClick={({ key }) => { if (key.startsWith('/')) onNavigate(key) }} />
}

function SiderFooter({ collapsed, onNavigate }: { collapsed: boolean; onNavigate: (path: string) => void }) {
  return (
    <div className="sider-bottom">
      {!collapsed && <div className="help-card"><span>EXECUTION GUIDE</span><strong>兼容测试执行指南</strong></div>}
      <Button type="primary" block={!collapsed} icon={<AppstoreOutlined />} onClick={() => onNavigate('/')}>{!collapsed && '返回工作台'}</Button>
    </div>
  )
}

function TopContext({ title }: { title: string }) {
  return <div className="top-context"><span>COMPATIBILITY LAB</span><b aria-hidden="true">/</b><strong>{title}</strong></div>
}

function useServiceHealth(): ServiceHealth {
  const [health, setHealth] = useState<ServiceHealth>(platformRuntime.mode === 'mock' ? 'mock' : 'checking')

  useEffect(() => {
    if (platformRuntime.mode === 'mock') return
    const monitor = createServiceHealthMonitor({
      url: `${platformRuntime.apiBaseUrl}/health`,
      onChange: setHealth,
      timeoutMs: 3000,
      intervalMs: 5000,
    })
    monitor.start()
    return () => monitor.stop()
  }, [])

  return health
}

function ServiceStatus({ health }: { health: ServiceHealth }) {
  const label = SERVICE_HEALTH_LABELS[health]
  if (health === 'mock') return <span className="top-status top-status--mock">{label}</span>
  if (health === 'checking' || health === 'retrying') {
    return <span className={`top-status top-status--${health}`}><LoadingOutlined /> {label}</span>
  }
  if (health === 'offline') {
    return <span className="top-status top-status--offline" title="请确认访问端与服务端连接同一局域网"><CloseCircleFilled /> {label}</span>
  }
  if (health === 'slow' || health === 'degraded') {
    return <span className={`top-status top-status--${health}`}><ExclamationCircleFilled /> {label}</span>
  }
  return <span className="top-status"><CheckCircleFilled /> {label}</span>
}

function UserArea() {
  const serviceHealth = useServiceHealth()
  return (
    <Space className="user-area">
      <Tag color="warning" className="local-mode-tag">Phase 0 · 本机单用户</Tag>
      <ServiceStatus health={serviceHealth} />
      <Avatar size="small">韩</Avatar>
      <Typography.Text className="user-name">韩震</Typography.Text>
      <span className="user-chevron" aria-hidden="true">⌄</span>
    </Space>
  )
}
