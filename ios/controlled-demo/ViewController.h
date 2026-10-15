#import <UIKit/UIKit.h>
NS_ASSUME_NONNULL_BEGIN
@interface ViewController : UIViewController
/// SceneDelegate passes the exact manifest path and hash supplied in the launch request.
- (void)startWithManifestPath:(NSString *)path expectedManifestSha256:(NSString *)hash;
@end
NS_ASSUME_NONNULL_END
