#import "VSDManifestRunner.h"
#import <VideoPostProcessorSDK/VideoPostProcessorSDK.h>
#import <CommonCrypto/CommonDigest.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdlib.h>

NSString * const VSDManifestProtocolIdentifier = @"morpho-video-stabilizer-manifest-ios";
NSString * const VSDManifestProtocolVersion = @"1";
NSString * const VSDManifestBundleIdentifier = @"com.morphoinc.VideoStabilizerDemoAPO";
static NSUInteger const MaxInputBytes = 64 * 1024 * 1024;
static NSUInteger const MaxOutputBytes = 64 * 1024 * 1024;
static NSString *hashData(NSData *data) {
    unsigned char digest[CC_SHA256_DIGEST_LENGTH]; CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    NSMutableString *hex = [NSMutableString new];
    for (NSUInteger i = 0; i < sizeof(digest); i++) [hex appendFormat:@"%02x", digest[i]];
    return hex;
}
static BOOL pattern(id value, NSString *regex) {
    return [value isKindOfClass:NSString.class] && [NSRegularExpression regularExpressionWithPattern:regex options:0 error:nil]
        && [(NSString *)value rangeOfString:regex options:NSRegularExpressionSearch].location != NSNotFound;
}
static BOOL identifier(id value) { return pattern(value, @"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$"); }
static BOOL sha(id value) { return pattern(value, @"^[a-f0-9]{64}$"); }
static BOOL version(id value) { return pattern(value, @"^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$"); }
static BOOL keys(id object, NSArray *expected) {
    return [object isKindOfClass:NSDictionary.class] && [NSSet setWithArray:[object allKeys]].count == expected.count
        && [[NSSet setWithArray:[object allKeys]] isEqualToSet:[NSSet setWithArray:expected]];
}
static BOOL integer(id value) {
    return [value isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID()
        && [value doubleValue] > 0 && [value doubleValue] <= 9007199254740991.0
        && floor([value doubleValue]) == [value doubleValue];
}
static NSDateFormatter *formatter(void) {
    NSDateFormatter *f = [NSDateFormatter new]; f.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    f.timeZone = [NSTimeZone timeZoneForSecondsFromGMT:0]; f.dateFormat = @"yyyy-MM-dd'T'HH:mm:ss.SSS'Z'"; f.lenient = NO;
    return f;
}
static NSDate *date(id value) {
    if (!pattern(value, @"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$")) return nil;
    NSDateFormatter *f = formatter(); NSDate *d = [f dateFromString:value];
    return d && [[f stringFromDate:d] isEqual:value] ? d : nil;
}
static BOOL artifact(id value, NSArray *extra) {
    if (!keys(value, [@[@"artifactId", @"sha256", @"version"] arrayByAddingObjectsFromArray:extra])) return NO;
    return identifier(value[@"artifactId"]) && sha(value[@"sha256"]) && version(value[@"version"]);
}
static BOOL named(id value) { return keys(value, @[@"id", @"version"]) && identifier(value[@"id"]) && version(value[@"version"]); }
static NSData *json(id object) {
    return [NSJSONSerialization dataWithJSONObject:object options:NSJSONWritingSortedKeys | NSJSONWritingWithoutEscapingSlashes error:nil];
}
static NSError *failure(NSString *code) {
    return [NSError errorWithDomain:@"com.morphoinc.VideoStabilizerDemo.manifest" code:1
        userInfo:@{@"code": code, NSLocalizedDescriptionKey: code}];
}
// Walk every existing directory component without following a symbolic link. Never resolve ../aliases.
static int directory(NSString *absolute) {
    if (![absolute hasPrefix:@"/"]) return -1;
    int fd = open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    for (NSString *part in absolute.pathComponents) {
        if ([part isEqual:@"/"]) continue;
        if (!part.length || [part isEqual:@"."] || [part isEqual:@".."]) { close(fd); return -1; }
        int next = openat(fd, part.UTF8String, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        close(fd); if (next < 0) return -1; fd = next;
    }
    return fd;
}
static int childDirectory(int parent, NSString *name, BOOL create) {
    if (create && mkdirat(parent, name.UTF8String, 0700) && errno != EEXIST) return -1;
    return openat(parent, name.UTF8String, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
}
static NSData *readFile(int dir, NSString *name, NSUInteger limit) {
    int fd = openat(dir, name.UTF8String, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return nil;
    struct stat before, after;
    if (fstat(fd, &before) || !S_ISREG(before.st_mode) || before.st_nlink != 1 || before.st_size <= 0 || (uint64_t)before.st_size > limit) { close(fd); return nil; }
    NSMutableData *data = [NSMutableData new]; unsigned char buffer[64 * 1024]; ssize_t length;
    while ((length = read(fd, buffer, sizeof(buffer))) > 0) {
        if (data.length + (NSUInteger)length > limit) { close(fd); return nil; }
        [data appendBytes:buffer length:(NSUInteger)length];
    }
    BOOL stable = length == 0 && !fstat(fd, &after) && before.st_size == after.st_size
        && before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec && before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec
        && before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec && before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec
        && data.length == (NSUInteger)before.st_size;
    close(fd); return stable ? data : nil;
}
// linkat publishes a fully written inode without replacing an existing name (rename would replace).
static BOOL publish(int dir, NSString *name, NSData *bytes, NSUInteger limit) {
    if (!bytes.length || bytes.length > limit) return NO;
    NSString *temp = [@".tmp-" stringByAppendingString:NSUUID.UUID.UUIDString];
    int fd = openat(dir, temp.UTF8String, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) return NO;
    NSUInteger offset = 0;
    while (offset < bytes.length) {
        ssize_t written = write(fd, (const char *)bytes.bytes + offset, bytes.length - offset);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) break;
        offset += (NSUInteger)written;
    }
    BOOL ok = offset == bytes.length && fsync(fd) == 0; close(fd);
    if (ok) ok = linkat(dir, temp.UTF8String, dir, name.UTF8String, 0) == 0;
    unlinkat(dir, temp.UTF8String, 0);
    return ok;
}
@interface VSDManifestRunner () {
    BOOL _running, _stopRequested, _poisoned;
}
@property(nonatomic, copy) NSString *documentsDirectory;
@property(nonatomic, strong) NSBundle *bundle;
@property(nonatomic) dispatch_queue_t queue;
@end
@implementation VSDManifestRunner
- (instancetype)initWithDocumentsDirectory:(NSString *)documentsDirectory bundle:(NSBundle *)bundle {
    self = [super init]; if (self) {
        // Foundation may strip /private and reintroduce /var aliases. Resolve only this trusted root.
        char *resolved = realpath(documentsDirectory.fileSystemRepresentation, NULL);
        if (!resolved) return nil;
        _documentsDirectory = [[NSFileManager defaultManager] stringWithFileSystemRepresentation:resolved length:strlen(resolved)];
        free(resolved); _bundle = bundle;
        _queue = dispatch_queue_create("com.morphoinc.manifest", DISPATCH_QUEUE_SERIAL);
    } return self;
}
- (BOOL)isRunning { @synchronized(self) { return _running; } }
- (void)requestStop { @synchronized(self) { _stopRequested = YES; } }
- (BOOL)stopped { @synchronized(self) { return _stopRequested; } }
- (BOOL)active:(NSDictionary *)m {
    NSDate *now = NSDate.date;
    return !self.stopped && [now compare:date(m[@"createdAt"])] != NSOrderedAscending && [now compare:date(m[@"deadlineAt"])] == NSOrderedAscending;
}
- (BOOL)valid:(NSDictionary *)m attempt:(NSString *)attempt {
    if (!keys(m, @[@"schemaVersion", @"taskId", @"deviceRunId", @"attemptId", @"deviceId", @"leaseId", @"fencingToken", @"createdAt", @"deadlineAt", @"environment", @"videos"])
        || ![m[@"schemaVersion"] isEqual:@"ios-execution@1"] || ![m[@"attemptId"] isEqual:attempt]) return NO;
    for (NSString *key in @[@"taskId", @"deviceRunId", @"attemptId", @"deviceId", @"leaseId"]) if (!identifier(m[key])) return NO;
    if (!integer(m[@"fencingToken"]) || !date(m[@"createdAt"]) || !date(m[@"deadlineAt"])
        || [date(m[@"deadlineAt"]) compare:date(m[@"createdAt"])] != NSOrderedDescending) return NO;
    NSDictionary *e = m[@"environment"];
    if (!keys(e, @[@"application", @"sdk", @"resources", @"template", @"protocol", @"testPlan", @"actualConnection"])) return NO;
    if (!artifact(e[@"application"], @[@"bundleId", @"preparationMode"]) || !artifact(e[@"sdk"], @[])
        || !named(e[@"template"]) || !named(e[@"protocol"]) || !named(e[@"testPlan"])) return NO;
    if (![e[@"application"][@"bundleId"] isEqual:VSDManifestBundleIdentifier]
        || ![NSBundle.mainBundle.bundleIdentifier isEqual:VSDManifestBundleIdentifier]
        || ![e[@"application"][@"preparationMode"] isEqual:@"xcode_project"]
        || ![e[@"protocol"][@"id"] isEqual:VSDManifestProtocolIdentifier] || ![e[@"protocol"][@"version"] isEqual:VSDManifestProtocolVersion]
        || ![e[@"testPlan"][@"id"] isEqual:@"compatibility"] || ![e[@"testPlan"][@"version"] isEqual:@"1"]
        || ![@[@"wired", @"network"] containsObject:e[@"actualConnection"]]) return NO;
    if (![e[@"resources"] isKindOfClass:NSArray.class] || [e[@"resources"] count] > 32) return NO;
    NSMutableSet *resources = [NSMutableSet new];
    for (id r in e[@"resources"]) { if (!artifact(r, @[]) || [resources containsObject:r[@"artifactId"]]) return NO; [resources addObject:r[@"artifactId"]]; }
    if (![m[@"videos"] isKindOfClass:NSArray.class] || ![m[@"videos"] count] || [m[@"videos"] count] > 256) return NO;
    NSMutableSet *seen = [NSMutableSet new]; NSUInteger sequence = 0, total = 0;
    for (id v in m[@"videos"]) {
        if (!keys(v, @[@"taskVideoId", @"artifactId", @"inputSha256", @"sizeBytes", @"sequence", @"inputPath", @"outputPath", @"resultPath"])
            || !identifier(v[@"taskVideoId"]) || !identifier(v[@"artifactId"]) || !sha(v[@"inputSha256"])
            || !integer(v[@"sizeBytes"]) || !integer(v[@"sequence"]) || [v[@"sequence"] unsignedLongLongValue] != ++sequence
            || [seen containsObject:v[@"taskVideoId"]] || [v[@"sizeBytes"] unsignedLongLongValue] > MaxInputBytes) return NO;
        total += [v[@"sizeBytes"] unsignedLongLongValue]; if (total > MaxInputBytes) return NO;
        [seen addObject:v[@"taskVideoId"]];
        for (NSArray *pair in @[@[@"inputPath", @"inputs", @"mp4"], @[@"outputPath", @"outputs", @"mp4"], @[@"resultPath", @"results", @"json"]]) {
            NSString *expected = [NSString stringWithFormat:@"attempts/%@/%@/%@.%@", attempt, pair[1], v[@"taskVideoId"], pair[2]];
            if (![v[pair[0]] isEqual:expected]) return NO;
        }
    }
    return YES;
}
- (NSDictionary *)process:(NSDictionary *)v manifest:(NSDictionary *)m hash:(NSString *)manifestHash root:(NSString *)root outputDir:(int)outputDir error:(NSError **)error {
    NSString *name = [v[@"taskVideoId"] stringByAppendingString:@".mp4"];
    struct stat st; if (!fstatat(outputDir, name.UTF8String, &st, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) { *error = failure(@"OUTPUT_EXISTS"); return nil; }
    // SDK accepts path strings, not descriptors. Transport must exclusively own the attempt while running.
    NSString *inputPath = [[root stringByAppendingPathComponent:@"inputs"] stringByAppendingPathComponent:name];
    NSString *outputPath = [[root stringByAppendingPathComponent:@"outputs"] stringByAppendingPathComponent:name];
    NSString *cal = [self.bundle pathForResource:@"g2_eis_calibration" ofType:@"bin"];
    NSString *ldc = [self.bundle pathForResource:@"morpho_ldc" ofType:@"bin"];
    NSString *denoiser = [self.bundle pathForResource:@"morpho_video_denoiser_setting" ofType:@"xml"];
    NSString *wdr = [self.bundle pathForResource:@"morpho_video_wdr_setting" ofType:@"xml"];
    if (!cal || !ldc || !denoiser || !wdr) { *error = failure(@"RESOURCE_MISSING"); return nil; }
    if (![self active:m]) { *error = failure(self.stopped ? @"CANCELLED" : @"EXECUTION_TIMEOUT"); return nil; }
    NSString *started = [formatter() stringFromDate:NSDate.date];
    MorphoInitParams p = {0};
    p.input_path = (char *)inputPath.UTF8String; p.output_path = (char *)outputPath.UTF8String; p.opt_dir = (char *)root.UTF8String;
    p.mask = MorphoVideoPostProcFeatureEIS | MorphoVideoPostProcFeatureCentralControl; p.log_level = MorphoVideoPostProcLogLevelDebug;
    p.eis_params.calibration_file = (char *)cal.UTF8String; p.eis_params.delay_num = 30;
    p.eis_params.output_width = 1920; p.eis_params.output_height = 1080; p.eis_params.clip_ratio_width = 0.8; p.eis_params.clip_ratio_height = 0.8;
    p.eis_params.options = MorphoVideoPostProcEISOptionsLeveling; p.eis_params.leveling_params.num = 1;
    p.eis_params.leveling_params.anchors[0] = 3; p.eis_params.leveling_params.leveling_angles[0] = 15;
    p.ldc_params.calibration_file = (char *)ldc.UTF8String; p.denoiser_params.delay_num = 1;
    p.denoiser_params.xml_file = (char *)denoiser.UTF8String; p.wdr_params.xml_file = (char *)wdr.UTF8String;
    p.media_config.decode_thread_count = 8; p.media_config.encode_thread_count = 8;
    VideoPostProcessorSDK *sdk = [VideoPostProcessorSDK new]; NSString *sdkError = nil;
    NSLog(@"[manifest] SDK version (diagnostic, not artifact attestation): %@", [sdk getVersion]);
    int ret = [sdk initialize:p];
    if (ret) sdkError = [NSString stringWithFormat:@"SDK_INIT_%d", ret];
    else if ([self active:m]) { ret = [sdk process]; if (ret) sdkError = [NSString stringWithFormat:@"SDK_PROCESS_%d", ret]; }
    // No undocumented concurrent stop/uninit while synchronous process is active.
    if (self.stopped) [sdk stop];
    int release = [sdk uninit];
    if (release) { @synchronized(self) { _poisoned = YES; } *error = failure(@"SDK_IDLE_UNPROVEN"); return nil; }
    if (![self active:m]) { *error = failure(self.stopped ? @"CANCELLED" : @"EXECUTION_TIMEOUT"); return nil; }
    NSData *outputBytes = sdkError ? nil : readFile(outputDir, name, MaxOutputBytes);
    if (!sdkError && !outputBytes) sdkError = @"OUTPUT_MISSING_OR_UNSAFE";
    NSMutableDictionary *r = [NSMutableDictionary new];
    for (NSString *key in @[@"taskId", @"deviceRunId", @"attemptId", @"deviceId", @"leaseId", @"fencingToken", @"environment"]) r[key] = m[key];
    r[@"schemaVersion"] = @"ios-video-result@1"; r[@"manifestSha256"] = manifestHash;
    r[@"taskVideoId"] = v[@"taskVideoId"]; r[@"inputSha256"] = v[@"inputSha256"];
    r[@"startedAt"] = started; r[@"completedAt"] = [formatter() stringFromDate:NSDate.date];
    r[@"sdkResult"] = @{@"status": sdkError ? @"failed" : @"passed", @"errorCode": sdkError ?: (id)NSNull.null};
    r[@"output"] = sdkError ? (id)NSNull.null : @{@"path":v[@"outputPath"], @"sizeBytes":@(outputBytes.length), @"sha256":hashData(outputBytes)};
    return r;
}
- (BOOL)startWithManifestPath:(NSString *)manifestPath expectedManifestSha256:(NSString *)expectedHash completion:(VSDManifestRunnerCompletion)completion error:(NSError **)error {
    if (![manifestPath isKindOfClass:NSString.class] || !sha(expectedHash)) { if (error) *error = failure(@"LAUNCH_INVALID"); return NO; }
    @synchronized(self) { if (_running) { if (error) *error = failure(@"RUNNER_BUSY"); return NO; } _running = YES; _stopRequested = NO; }
    NSString *path = manifestPath.copy; NSString *expected = expectedHash.copy;
    dispatch_async(self.queue, ^{
        NSError *err = nil; NSDictionary *m = nil; NSMutableArray *completed = [NSMutableArray new];
        int attempts = -1, root = -1, inputs = -1, outputs = -1, results = -1;
        NSString *prefix = [self.documentsDirectory stringByAppendingPathComponent:@"compat-platform/attempts"];
        NSString *attempt = path.stringByDeletingLastPathComponent.lastPathComponent;
        NSString *canonical = [[prefix stringByAppendingPathComponent:attempt] stringByAppendingPathComponent:@"test-manifest.json"];
        do {
            if (!identifier(attempt) || ![path isEqual:canonical]) { err = failure(@"MANIFEST_PATH_INVALID"); break; }
            attempts = directory(prefix); if (attempts < 0) { err = failure(@"ATTEMPT_UNSAFE"); break; }
            root = childDirectory(attempts, attempt, NO); if (root < 0) { err = failure(@"ATTEMPT_UNSAFE"); break; }
            NSData *bytes = readFile(root, @"test-manifest.json", 256 * 1024);
            if (!bytes || ![hashData(bytes) isEqual:expected]) { err = failure(@"MANIFEST_HASH_MISMATCH"); break; }
            m = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
            if (![self valid:m attempt:attempt]) { err = failure(@"MANIFEST_INVALID"); break; }
            NSMutableData *canonicalBytes = [json(m) mutableCopy]; [canonicalBytes appendBytes:"\n" length:1];
            if (![bytes isEqual:canonicalBytes]) { err = failure(@"MANIFEST_NONCANONICAL"); break; }
            if (![self active:m]) { err = failure(self.stopped ? @"CANCELLED" : @"EXECUTION_TIMEOUT"); break; }
            inputs = childDirectory(root, @"inputs", NO); if (inputs < 0) { err = failure(@"INPUT_UNSAFE"); break; }
            for (NSDictionary *v in m[@"videos"]) {
                NSData *data = readFile(inputs, [v[@"taskVideoId"] stringByAppendingString:@".mp4"], MaxInputBytes);
                if (!data || data.length != [v[@"sizeBytes"] unsignedLongLongValue] || ![hashData(data) isEqual:v[@"inputSha256"]]) { err = failure(@"INPUT_IDENTITY_MISMATCH"); break; }
            }
            if (err) break;
            outputs = childDirectory(root, @"outputs", YES); results = childDirectory(root, @"results", YES);
            if (outputs < 0 || results < 0) { err = failure(@"OUTPUT_UNSAFE"); break; }
            for (NSDictionary *v in m[@"videos"]) {
                NSString *resultName = [v[@"taskVideoId"] stringByAppendingString:@".json"];
                struct stat st;
                if (!fstatat(results, resultName.UTF8String, &st, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) { err = failure(@"RESULT_EXISTS"); break; }
                NSString *markerName = [resultName stringByAppendingString:@".complete"];
                if (!fstatat(results, markerName.UTF8String, &st, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) { err = failure(@"RESULT_EXISTS"); break; }
                NSDictionary *r = [self process:v manifest:m hash:expected root:path.stringByDeletingLastPathComponent outputDir:outputs error:&err];
                if (!r) break;
                NSData *rbytes = json(r);
                NSDictionary *marker = @{@"schemaVersion":@"ios-result-complete@1", @"attemptId":attempt, @"taskVideoId":v[@"taskVideoId"],
                    @"manifestSha256":expected, @"resultPath":v[@"resultPath"], @"resultSha256":hashData(rbytes)};
                if (![self active:m]) { err = failure(self.stopped ? @"CANCELLED" : @"EXECUTION_TIMEOUT"); break; }
                if (!publish(results, resultName, rbytes, 64 * 1024) || !publish(results, markerName, json(marker), 4096)) { err = failure(@"RESULT_PUBLICATION_FAILED"); break; }
                [completed addObject:v[@"taskVideoId"]];
            }
        } while (NO);
        if (results >= 0) close(results); if (outputs >= 0) close(outputs); if (inputs >= 0) close(inputs);
        if (root >= 0) close(root); if (attempts >= 0) close(attempts);
        BOOL idle;
        @synchronized(self) { idle = !_poisoned; if (idle) _running = NO; }
        if (completion) completion(err, @{@"attemptId":identifier(attempt) ? attempt : @"", @"completedTaskVideoIds":completed.copy,
            @"stopped":@(self.stopped), @"idleConfirmed":@(idle)});
    });
    return YES;
}
@end
