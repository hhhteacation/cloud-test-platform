//
//  VSDManifestRunner.h
//  VideoStabilizerDemo
//
//  Controlled manifest protocol for the compatibility test runner.
//  Authoritative overlay source; copied into an isolated Demo work copy.
//

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

FOUNDATION_EXPORT NSString * const VSDManifestProtocolIdentifier;
FOUNDATION_EXPORT NSString * const VSDManifestProtocolVersion;
FOUNDATION_EXPORT NSString * const VSDManifestBundleIdentifier;

/// Completion is diagnostic; check idleConfirmed. SDK teardown failure retains running/busy.
/// The returned dictionary is diagnostic-only; result files are the protocol output.
typedef void (^VSDManifestRunnerCompletion)(NSError * _Nullable error,
                                             NSDictionary * _Nullable summary);

@interface VSDManifestRunner : NSObject

- (instancetype)initWithDocumentsDirectory:(NSString *)documentsDirectory
                                   bundle:(NSBundle *)bundle NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

/// Starts exactly the manifest identified by the canonical Documents path.
/// It never scans Documents for arbitrary MP4 files.
- (BOOL)startWithManifestPath:(NSString *)manifestPath
          expectedManifestSha256:(NSString *)expectedManifestSha256
                    completion:(VSDManifestRunnerCompletion)completion
                         error:(NSError * _Nullable * _Nullable)error;

/// Cooperative cancellation: no concurrent vendor calls. Waits for process to return, then stops/tears down.
/// This is not a bounded/prompt stop and is never physical idle proof.
- (void)requestStop;

@property(nonatomic, readonly, getter=isRunning) BOOL running;

@end

NS_ASSUME_NONNULL_END
