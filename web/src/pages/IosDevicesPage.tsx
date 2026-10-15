import { Alert, Typography } from 'antd'
import { IosDevicesSection } from './IosDevicesSection'

export function IosDevicesPage() {
  return <div className="page"><div className="page-heading"><div><Typography.Title level={2}>iOS 设备</Typography.Title>
    <Typography.Text type="secondary">使用 UDID 定位 iPhone，配对、开发者模式、锁屏及应用信任分别验证。</Typography.Text></div></div>
    <Alert className="mode-alert" type="warning" showIcon message="现有设备维护能力；新测试流程尚未通过真机 Gate"
      description="连接在线不代表设备或应用已就绪，不能把未知状态解释成授权完成。" />
    <IosDevicesSection />
  </div>
}
