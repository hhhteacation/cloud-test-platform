#import "ViewController.h"
#import "VSDManifestRunner.h"
@interface ViewController ()
@property(nonatomic, strong) UILabel *label;
@property(nonatomic, strong) VSDManifestRunner *runner;
@property(nonatomic) UIBackgroundTaskIdentifier backgroundTask;
@end
@implementation ViewController
- (void)viewDidLoad {
    [super viewDidLoad];
    self.backgroundTask = UIBackgroundTaskInvalid;
    self.label = [UILabel new]; self.label.textAlignment = NSTextAlignmentCenter; self.label.numberOfLines = 0;
    self.label.text = @"等待受控测试 manifest";
    [self.view addSubview:self.label]; self.label.translatesAutoresizingMaskIntoConstraints = NO;
    [NSLayoutConstraint activateConstraints:@[
        [self.label.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor constant:24],
        [self.label.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor constant:-24],
        [self.label.centerYAnchor constraintEqualToAnchor:self.view.centerYAnchor]]];
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    self.runner = [[VSDManifestRunner alloc] initWithDocumentsDirectory:documents bundle:NSBundle.mainBundle];
}
- (void)endBackgroundTask {
    NSAssert(NSThread.isMainThread, @"UIKit lifecycle must run on main thread");
    if (self.backgroundTask == UIBackgroundTaskInvalid) return;
    [[UIApplication sharedApplication] endBackgroundTask:self.backgroundTask]; self.backgroundTask = UIBackgroundTaskInvalid;
}
- (void)startWithManifestPath:(NSString *)path expectedManifestSha256:(NSString *)hash {
    [self loadViewIfNeeded];
    if (self.runner.isRunning) { self.label.text = @"已有任务运行中或停止尚未确认"; return; }
    __weak typeof(self) weakSelf = self;
    self.backgroundTask = [[UIApplication sharedApplication] beginBackgroundTaskWithExpirationHandler:^{
        __strong typeof(weakSelf) self = weakSelf;
        [self.runner requestStop];
        // Releasing OS background time is NOT an idle proof. The runner remains busy until process returns.
        [self endBackgroundTask]; self.label.text = @"后台时间到期，等待 SDK 执行结束";
    }];
    NSError *error = nil;
    BOOL accepted = [self.runner startWithManifestPath:path expectedManifestSha256:hash completion:^(NSError *err, NSDictionary *summary) {
        dispatch_async(dispatch_get_main_queue(), ^{
            __strong typeof(weakSelf) self = weakSelf;
            [self endBackgroundTask];
            if (err) self.label.text = [NSString stringWithFormat:@"执行未通过／已停止\n%@", err.userInfo[@"code"] ?: err.localizedDescription];
            else self.label.text = [NSString stringWithFormat:@"结果已发布（不代表平台验收通过）\n视频数：%lu", (unsigned long)[summary[@"completedTaskVideoIds"] count]];
        });
    } error:&error];
    if (!accepted) { [self endBackgroundTask]; self.label.text = [NSString stringWithFormat:@"无法启动\n%@", error.localizedDescription]; }
    else self.label.text = @"已接收 manifest，执行中";
}
@end
