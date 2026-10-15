#import "SceneDelegate.h"
#import "ViewController.h"
#include <stdlib.h>
#include <string.h>
@interface SceneDelegate ()
@end
@implementation SceneDelegate
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    if (![scene isKindOfClass:UIWindowScene.class]) return;
    if (options.URLContexts.count == 1) [self handleManifestURL:options.URLContexts.anyObject.URL];
}
- (void)scene:(UIScene *)scene openURLContexts:(NSSet<UIOpenURLContext *> *)contexts {
    if (contexts.count == 1) [self handleManifestURL:contexts.anyObject.URL];
}
- (void)handleManifestURL:(NSURL *)url {
    NSURLComponents *c = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
    if (![c.scheme isEqual:@"morpho-stabilizer"] || ![c.host isEqual:@"run"] || c.port || c.user || c.password || c.fragment || c.path.length) return;
    if (c.queryItems.count != 2) return;
    NSMutableDictionary *params = [NSMutableDictionary new];
    for (NSURLQueryItem *item in c.queryItems) {
        if (!item.value || params[item.name] || ![@[@"manifest", @"sha256"] containsObject:item.name]) return;
        params[item.name] = item.value;
    }
    NSString *relative = params[@"manifest"], *hash = params[@"sha256"];
    NSString *pattern = @"^Documents/compat-platform/attempts/[A-Za-z0-9][A-Za-z0-9_-]{0,127}/test-manifest\\.json$";
    if ([relative rangeOfString:pattern options:NSRegularExpressionSearch].location == NSNotFound
        || [hash rangeOfString:@"^[a-f0-9]{64}$" options:NSRegularExpressionSearch].location == NSNotFound) return;
    NSString *systemDocuments = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    char *resolved = realpath(systemDocuments.fileSystemRepresentation, NULL);
    if (!resolved) return;
    NSString *documents = [[NSFileManager defaultManager] stringWithFileSystemRepresentation:resolved length:strlen(resolved)];
    free(resolved);
    NSString *path = [documents stringByAppendingPathComponent:[relative substringFromIndex:@"Documents/".length]];
    dispatch_async(dispatch_get_main_queue(), ^{
        UIViewController *root = self.window.rootViewController;
        if ([root isKindOfClass:ViewController.class]) [(ViewController *)root startWithManifestPath:path expectedManifestSha256:hash];
    });
}
@end
