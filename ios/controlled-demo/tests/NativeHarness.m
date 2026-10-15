// Host-only fake SDK. The actual runner is compiled unchanged; no vendor binary is linked.
#import <Foundation/Foundation.h>
#import <VideoPostProcessorSDK/VideoPostProcessorSDK.h>
#import "VSDManifestRunner.h"
#include <unistd.h>

const int MORPHO_ERROR_FORCE_STOP = -1;
const int MORPHO_ERROR_CALIBRATION_FILE_NOT_ACCESS = -2;
const int MORPHO_ERROR_CALIBRATION_FILE_NULL = -3;
const int MORPHO_ERROR_OUTPUT_PATH_NULL = -4;
const int MORPHO_ERROR_OPT_PATH_NULL = -5;
const int MORPHO_ERROR_OPT_FILE_NULL = -6;
const int MORPHO_ERROR_INPUT_PATH_NULL = -7;
static NSString *mode(void) { return NSProcessInfo.processInfo.environment[@"VSD_TEST_MODE"] ?: @"ok"; }
static int initialized, processed, released, stopCalls;
static dispatch_semaphore_t processEntered;
@interface VideoPostProcessorSDK ()
@property(nonatomic, copy) NSString *input;
@property(nonatomic, copy) NSString *output;
@end
@implementation VideoPostProcessorSDK
+ (void)setLogCallback:(morpho_app_log_cb)callback {}
- (NSString *)getVersion { return @"HOST_FAKE_NOT_VENDOR_SDK"; }
- (int)initialize:(MorphoInitParams)params {
    initialized++;
    self.input = @(params.input_path); self.output = @(params.output_path);
    return [mode() isEqualToString:@"init-fail"] ? -11 : 0;
}
- (int)process {
    processed++; dispatch_semaphore_signal(processEntered);
    if ([mode() hasPrefix:@"slow"]) usleep(250000);
    if ([mode() isEqualToString:@"process-fail"]) return -12;
    if (![mode() isEqualToString:@"missing-output"]) {
        [@"host-fake-output" writeToFile:self.output atomically:NO encoding:NSUTF8StringEncoding error:nil];
    }
    return 0;
}
- (int)stop { stopCalls++; return 0; }
- (int)uninit { released++; return [mode() isEqualToString:@"uninit-fail"] ? -13 : 0; }
- (int)getFailedCode:(int[1])failedCode { *failedCode = 5; return 0; }
- (int)getProgress:(unsigned int *)progress { *progress = 100; return 0; }
- (int)getAppliedFeatureMask:(unsigned int *)mask { *mask = MorphoVideoPostProcFeatureEIS; return 0; }
@end
int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc < 4) return 2;
        processEntered = dispatch_semaphore_create(0);
        VSDManifestRunner *runner = [[VSDManifestRunner alloc] initWithDocumentsDirectory:@(argv[1]) bundle:NSBundle.mainBundle];
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block NSDictionary *report;
        NSError *error = nil;
        BOOL accepted = [runner startWithManifestPath:@(argv[2]) expectedManifestSha256:@(argv[3]) completion:^(NSError *err, NSDictionary *summary) {
            report = @{ @"error": err.userInfo[@"code"] ?: (id)NSNull.null, @"summary": summary ?: @{},
                @"runningAfterCompletion": @(runner.isRunning) };
            dispatch_semaphore_signal(done);
        } error:&error];
        BOOL held = NO; BOOL duplicateRejected = NO;
        if (accepted && [mode() hasPrefix:@"slow"]) {
            if (dispatch_semaphore_wait(processEntered, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC))) return 3;
            if ([mode() isEqualToString:@"slow-stop"]) [runner requestStop];
            held = runner.isRunning;
            duplicateRejected = ![runner startWithManifestPath:@(argv[2]) expectedManifestSha256:@(argv[3]) completion:^(NSError *e, NSDictionary *s) {} error:nil];
        }
        if (accepted && dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC))) return 4;
        NSMutableDictionary *out = [report ?: @{ @"error": error.userInfo[@"code"] ?: @"REJECTED", @"summary": @{} } mutableCopy];
        out[@"initialized"] = @(initialized); out[@"processed"] = @(processed); out[@"released"] = @(released);
        out[@"stopCalls"] = @(stopCalls); out[@"heldUntilProcessReturns"] = @(held); out[@"duplicateRejected"] = @(duplicateRejected);
        NSData *bytes = [NSJSONSerialization dataWithJSONObject:out options:NSJSONWritingSortedKeys error:nil];
        fwrite(bytes.bytes, 1, bytes.length, stdout); fputc('\n', stdout);
    }
    return 0;
}
