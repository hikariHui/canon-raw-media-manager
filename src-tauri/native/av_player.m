#import <AVFoundation/AVFoundation.h>
#import <AppKit/AppKit.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <QuartzCore/QuartzCore.h>

#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if !__has_feature(objc_arc)
#error "av_player.m must be compiled with ARC (-fobjc-arc)"
#endif

typedef struct {
  double duration;
  double width;
  double height;
} DSHNativeVideoInfo;

typedef struct {
  double current_time;
  double duration;
  double volume;
  double width;
  double height;
  char *error_message;
  uint8_t is_playing;
  uint8_t muted;
  uint8_t ended;
  uint8_t error_is_lut;
} DSHNativeVideoState;

typedef void (*DSHNativeVideoLoadCallback)(int32_t status, const DSHNativeVideoInfo *info,
                                           const char *errorMessage, void *context);
typedef void (*DSHNativeVideoSeekCallback)(int32_t status, const char *errorMessage, void *context);

static NSString *const DSHAVErrorDomain = @"com.canonrawmediamanager.native-video";

static NSError *DSHAVError(NSString *message) {
  return [NSError errorWithDomain:DSHAVErrorDomain
                             code:1
                         userInfo:@{NSLocalizedDescriptionKey : message}];
}

static NSError *DSHAVExceptionError(NSException *exception) {
  NSString *reason = exception.reason.length > 0 ? exception.reason : exception.name;
  return DSHAVError([NSString stringWithFormat:@"Native video exception: %@", reason]);
}

static void *DSHAVItemStatusObservationContext = &DSHAVItemStatusObservationContext;
static void *DSHAVItemErrorObservationContext = &DSHAVItemErrorObservationContext;

@interface DSHAVLUT : NSObject
@property(nonatomic, strong) NSData *cubeData;
@property(nonatomic, assign) NSUInteger dimension;
@property(atomic, assign) double intensity;
@property(nonatomic, strong) CIVector *domainMinimum;
@property(nonatomic, strong) CIVector *domainMaximum;
@end

@implementation DSHAVLUT
@end

@interface DSHAVLoadRequest : NSObject
@property(nonatomic, strong) AVURLAsset *asset;
@property(nonatomic, assign) uint64_t generation;
@property(nonatomic, assign) DSHNativeVideoLoadCallback callback;
@property(nonatomic, assign) void *context;
@property(nonatomic, assign) BOOL completed;
- (void)finishWithInfo:(DSHNativeVideoInfo)info error:(NSError *)error;
@end

@implementation DSHAVLoadRequest

- (void)finishWithInfo:(DSHNativeVideoInfo)info error:(NSError *)error {
  if (self.completed) {
    return;
  }
  self.completed = YES;
  if (!self.callback) {
    return;
  }

  if (error) {
    NSString *message = error.localizedDescription ?: @"Unknown native video load error";
    self.callback(1, NULL, message.UTF8String, self.context);
  } else {
    self.callback(0, &info, NULL, self.context);
  }
}

@end

@interface DSHAVPlayerView : NSView
@property(nonatomic, strong) AVPlayerLayer *playerLayer;
- (instancetype)initWithPlayer:(AVPlayer *)player;
- (void)setStageFrame:(CGRect)frame;
@end

@implementation DSHAVPlayerView

- (instancetype)initWithPlayer:(AVPlayer *)player {
  self = [super initWithFrame:NSZeroRect];
  if (self) {
    self.wantsLayer = YES;
    self.layer = [CALayer layer];
    self.layer.backgroundColor = NSColor.blackColor.CGColor;
    // This outer view owns the visible intersection. The player layer keeps
    // the full stage geometry and is clipped, rather than re-aspect-fitted.
    self.layer.masksToBounds = YES;

    _playerLayer = [AVPlayerLayer playerLayerWithPlayer:player];
    _playerLayer.frame = CGRectZero;
    _playerLayer.videoGravity = AVLayerVideoGravityResizeAspect;
    _playerLayer.backgroundColor = NSColor.blackColor.CGColor;
    _playerLayer.actions = @{
      @"frame" : [NSNull null],
      @"bounds" : [NSNull null],
      @"position" : [NSNull null]
    };
    [self.layer addSublayer:_playerLayer];

    // Attaching must never reveal a native surface before set_frame/load.
    self.hidden = YES;
  }
  return self;
}

- (void)setStageFrame:(CGRect)frame {
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  self.playerLayer.frame = frame;
  self.playerLayer.contentsScale = self.window.backingScaleFactor ?: 1.0;
  [CATransaction commit];
}

- (void)layout {
  [super layout];
  // Never reset playerLayer.frame to bounds here: bounds describe the clip,
  // while the layer must retain its full stage size and relative offset.
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  self.playerLayer.contentsScale = self.window.backingScaleFactor ?: 1.0;
  [CATransaction commit];
}

- (NSView *)hitTest:(NSPoint)point {
  // Let clicks in the video rectangle reach the WKWebView underneath.
  return nil;
}

@end

@interface DSHAVPlayerController : NSObject
@property(nonatomic, strong) AVPlayer *player;
@property(nonatomic, strong) DSHAVPlayerView *playerView;
@property(nonatomic, weak) NSWindow *window;
@property(nonatomic, strong) CIContext *ciContext;
@property(nonatomic, strong) AVPlayerItem *observedItem;
@property(nonatomic, strong) DSHAVLUT *lut;
@property(nonatomic, strong) DSHAVLoadRequest *pendingLoad;
@property(nonatomic, assign) uint64_t highestRequestGeneration;
@property(nonatomic, assign) BOOL hasRequestGeneration;
@property(nonatomic, copy) NSString *errorMessage;
@property(nonatomic, assign) BOOL errorIsLut;
@property(nonatomic, assign) CMTime positionBeforeLUTError;
@property(nonatomic, assign) BOOL playIntentBeforeLUTError;
@property(nonatomic, assign) BOOL hasLUTErrorRecoveryState;
@property(nonatomic, assign) CGRect requestedStageFrame;
@property(nonatomic, assign) CGRect requestedClipFrame;
@property(nonatomic, assign) BOOL hasVisibleFrame;
@property(nonatomic, assign) BOOL playIntent;
@property(nonatomic, assign) BOOL ended;
@property(nonatomic, assign) double duration;
@property(nonatomic, assign) double width;
@property(nonatomic, assign) double height;

+ (instancetype)sharedController;
- (BOOL)attachWindow:(NSWindow *)window error:(NSError **)error;
- (void)setViewportFrame:(CGRect)frame clipFrame:(CGRect)clipFrame;
- (void)loadPath:(NSString *)path
    requestGeneration:(uint64_t)requestGeneration
             callback:(DSHNativeVideoLoadCallback)callback
              context:(void *)context;
- (BOOL)playWithError:(NSError **)error;
- (void)pause;
- (void)seekToSeconds:(double)seconds
             callback:(DSHNativeVideoSeekCallback)callback
              context:(void *)context;
- (BOOL)setVolume:(double)volume error:(NSError **)error;
- (void)setMuted:(BOOL)muted;
- (void)unload;
- (void)detach;
- (BOOL)setLUTSize:(uint32_t)size
              bytes:(const uint8_t *)bytes
             length:(size_t)length
          intensity:(double)intensity
        domainMinimum:(const double *)domainMinimum
        domainMaximum:(const double *)domainMaximum
              error:(NSError **)error;
- (BOOL)setLUTIntensity:(double)intensity error:(NSError **)error;
- (void)clearLUT;
- (void)recoverFromLUTError;
- (DSHNativeVideoState)state;
@end

@implementation DSHAVPlayerController

+ (instancetype)sharedController {
  static DSHAVPlayerController *controller;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    controller = [[DSHAVPlayerController alloc] init];
  });
  return controller;
}

- (instancetype)init {
  self = [super init];
  if (self) {
    _player = [[AVPlayer alloc] init];
    _player.actionAtItemEnd = AVPlayerActionAtItemEndPause;
    _playerView = [[DSHAVPlayerView alloc] initWithPlayer:_player];
    _ciContext = [CIContext contextWithOptions:@{kCIContextUseSoftwareRenderer : @NO}];
    _requestedStageFrame = CGRectZero;
    _requestedClipFrame = CGRectZero;
    _hasVisibleFrame = NO;
    _playIntent = NO;
    _ended = NO;
  }
  return self;
}

- (void)dealloc {
  [[NSNotificationCenter defaultCenter] removeObserver:self];
  [self removeItemObserver];
  [_pendingLoad.asset cancelLoading];
  [_player pause];
  _playerView.playerLayer.player = nil;
}

- (void)clearError {
  self.errorMessage = nil;
  self.errorIsLut = NO;
  self.positionBeforeLUTError = kCMTimeZero;
  self.playIntentBeforeLUTError = NO;
  self.hasLUTErrorRecoveryState = NO;
}

- (void)clearLUTError {
  if (self.errorIsLut) {
    [self clearError];
  }
}

- (void)recordError:(NSError *)error isLUT:(BOOL)isLUT {
  if (!NSThread.isMainThread) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [self recordError:error isLUT:isLUT];
    });
    return;
  }

  // Keep the first failure stable until an explicit corrective operation.
  // In particular, an item failure caused by finishWithError must not replace
  // the original Core Image error and flip errorIsLut back to false.
  if (self.errorMessage.length > 0) {
    return;
  }
  if (isLUT) {
    // Capture recovery state before finishWithError can fail the item and the
    // subsequent KVO callback pauses it or clears playIntent.
    CMTime position = self.player.currentTime;
    self.positionBeforeLUTError = CMTIME_IS_NUMERIC(position) ? position : kCMTimeZero;
    self.playIntentBeforeLUTError = self.playIntent;
    self.hasLUTErrorRecoveryState = YES;
  }
  self.errorMessage = error.localizedDescription ?: @"Unknown native video playback error";
  self.errorIsLut = isLUT;
}

- (BOOL)attachWindow:(NSWindow *)window error:(NSError **)error {
  if (![window isKindOfClass:[NSWindow class]]) {
    if (error) {
      *error = DSHAVError(@"The Tauri window did not provide a valid NSWindow");
    }
    return NO;
  }

  NSView *contentView = window.contentView;
  if (!contentView) {
    if (error) {
      *error = DSHAVError(@"The NSWindow has no contentView");
    }
    return NO;
  }

  if (self.playerView.superview != contentView) {
    [self.playerView removeFromSuperview];
    [contentView addSubview:self.playerView];
    self.hasVisibleFrame = NO;
    self.requestedStageFrame = CGRectZero;
    self.requestedClipFrame = CGRectZero;
    self.playerView.frame = NSZeroRect;
    self.playerView.hidden = YES;
  }

  self.window = window;
  [self updateViewGeometry];
  return YES;
}

- (void)setViewportFrame:(CGRect)frame clipFrame:(CGRect)clipFrame {
  self.requestedStageFrame = frame;
  self.requestedClipFrame = clipFrame;
  self.hasVisibleFrame = frame.size.width > 0.0 && frame.size.height > 0.0 &&
                         clipFrame.size.width > 0.0 && clipFrame.size.height > 0.0;
  [self updateViewGeometry];
}

- (void)updateViewGeometry {
  NSView *contentView = self.playerView.superview;
  if (!contentView || !self.hasVisibleFrame) {
    self.playerView.hidden = YES;
    return;
  }

  CGRect stageFrame = self.requestedStageFrame;
  CGRect clipFrame = self.requestedClipFrame;
  // CSS/WebKit coordinates are top-left based; NSWindow's contentView is
  // bottom-left based. CSS pixels and AppKit points use the same scale.
  CGFloat contentHeight = NSHeight(contentView.bounds);
  CGRect nativeStage =
      CGRectMake(stageFrame.origin.x, contentHeight - stageFrame.origin.y - stageFrame.size.height,
                 stageFrame.size.width, stageFrame.size.height);
  CGRect nativeClip =
      CGRectMake(clipFrame.origin.x, contentHeight - clipFrame.origin.y - clipFrame.size.height,
                 clipFrame.size.width, clipFrame.size.height);
  self.playerView.frame = nativeClip;
  [self.playerView setStageFrame:CGRectMake(nativeStage.origin.x - nativeClip.origin.x,
                                            nativeStage.origin.y - nativeClip.origin.y,
                                            nativeStage.size.width, nativeStage.size.height)];
  self.playerView.hidden = self.player.currentItem == nil;
}

- (void)removeItemObserver {
  if (self.observedItem) {
    [[NSNotificationCenter defaultCenter] removeObserver:self
                                                    name:AVPlayerItemDidPlayToEndTimeNotification
                                                  object:self.observedItem];
    [[NSNotificationCenter defaultCenter] removeObserver:self
                                                    name:AVPlayerItemFailedToPlayToEndTimeNotification
                                                  object:self.observedItem];
    [self.observedItem removeObserver:self forKeyPath:@"status" context:DSHAVItemStatusObservationContext];
    [self.observedItem removeObserver:self forKeyPath:@"error" context:DSHAVItemErrorObservationContext];
    self.observedItem = nil;
  }
}

- (void)observeItem:(AVPlayerItem *)item {
  [self removeItemObserver];
  self.observedItem = item;
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(itemDidPlayToEnd:)
                                               name:AVPlayerItemDidPlayToEndTimeNotification
                                             object:item];
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(itemFailedToPlayToEnd:)
                                               name:AVPlayerItemFailedToPlayToEndTimeNotification
                                             object:item];
  [item addObserver:self
         forKeyPath:@"status"
            options:NSKeyValueObservingOptionNew
            context:DSHAVItemStatusObservationContext];
  [item addObserver:self
         forKeyPath:@"error"
            options:NSKeyValueObservingOptionNew
            context:DSHAVItemErrorObservationContext];
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change
                       context:(void *)context {
  (void)keyPath;
  (void)change;
  if (context != DSHAVItemStatusObservationContext && context != DSHAVItemErrorObservationContext) {
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
    return;
  }

  AVPlayerItem *item = object;
  if (!NSThread.isMainThread) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [self updateErrorForObservedItem:item];
    });
    return;
  }
  [self updateErrorForObservedItem:item];
}

- (void)updateErrorForObservedItem:(AVPlayerItem *)item {
  if (item != self.observedItem || item != self.player.currentItem) {
    return;
  }
  if (item.status == AVPlayerItemStatusFailed || item.error) {
    [self recordError:item.error ?: DSHAVError(@"AVPlayerItem failed during playback") isLUT:NO];
    self.playIntent = NO;
    [self.player pause];
  }
}

- (void)itemFailedToPlayToEnd:(NSNotification *)notification {
  if (!NSThread.isMainThread) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [self itemFailedToPlayToEnd:notification];
    });
    return;
  }
  if (notification.object == self.player.currentItem) {
    NSError *error = notification.userInfo[AVPlayerItemFailedToPlayToEndTimeErrorKey];
    [self recordError:error ?: DSHAVError(@"AVPlayerItem failed to play to the end") isLUT:NO];
    self.playIntent = NO;
    [self.player pause];
  }
}

- (void)itemDidPlayToEnd:(NSNotification *)notification {
  if (!NSThread.isMainThread) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [self itemDidPlayToEnd:notification];
    });
    return;
  }

  if (notification.object == self.player.currentItem) {
    self.ended = YES;
    self.playIntent = NO;
  }
}

- (AVVideoComposition *)compositionForAsset:(AVAsset *)asset lut:(DSHAVLUT *)lut {
  __weak DSHAVPlayerController *weakSelf = self;
  // The asynchronous replacement cannot be awaited on the main thread from
  // this synchronous command without blocking the completion callback.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  return [AVVideoComposition videoCompositionWithAsset:asset
                             applyingCIFiltersWithHandler:^(
                                 AVAsynchronousCIImageFilteringRequest *request) {
                               @autoreleasepool {
                                 CIImage *sourceImage = request.sourceImage;
                                 CIImage *outputImage = sourceImage;
                                 DSHAVPlayerController *strongSelf = weakSelf;

                                 @try {
                                   if (!strongSelf) {
                                     [request finishWithError:DSHAVError(@"Native video player was released")];
                                     return;
                                   }
                                   // Read the captured LUT object on every request. Intensity
                                   // changes therefore need no composition rebuild or seek.
                                   double intensity = lut.intensity;
                                   if (intensity > 0.0) {
                                     CIImage *cubeInput = sourceImage;
                                     double minR = [lut.domainMinimum valueAtIndex:0];
                                     double minG = [lut.domainMinimum valueAtIndex:1];
                                     double minB = [lut.domainMinimum valueAtIndex:2];
                                     double maxR = [lut.domainMaximum valueAtIndex:0];
                                     double maxG = [lut.domainMaximum valueAtIndex:1];
                                     double maxB = [lut.domainMaximum valueAtIndex:2];
                                     BOOL needsDomainMapping =
                                         minR != 0.0 || minG != 0.0 || minB != 0.0 || maxR != 1.0 ||
                                         maxG != 1.0 || maxB != 1.0;

                                     if (needsDomainMapping) {
                                       double scaleR = 1.0 / (maxR - minR);
                                       double scaleG = 1.0 / (maxG - minG);
                                       double scaleB = 1.0 / (maxB - minB);
                                       CIFilter *matrix = [CIFilter filterWithName:@"CIColorMatrix"];
                                       [matrix setDefaults];
                                       [matrix setValue:cubeInput forKey:kCIInputImageKey];
                                       [matrix setValue:[CIVector vectorWithX:scaleR Y:0.0 Z:0.0 W:0.0]
                                                 forKey:@"inputRVector"];
                                       [matrix setValue:[CIVector vectorWithX:0.0 Y:scaleG Z:0.0 W:0.0]
                                                 forKey:@"inputGVector"];
                                       [matrix setValue:[CIVector vectorWithX:0.0 Y:0.0 Z:scaleB W:0.0]
                                                 forKey:@"inputBVector"];
                                       [matrix setValue:[CIVector vectorWithX:0.0 Y:0.0 Z:0.0 W:1.0]
                                                 forKey:@"inputAVector"];
                                       [matrix setValue:[CIVector vectorWithX:-minR * scaleR
                                                                            Y:-minG * scaleG
                                                                            Z:-minB * scaleB
                                                                            W:0.0]
                                                 forKey:@"inputBiasVector"];
                                       cubeInput = matrix.outputImage;
                                     }

                                     CIFilter *cube = [CIFilter filterWithName:@"CIColorCube"];
                                     [cube setDefaults];
                                     [cube setValue:cubeInput forKey:kCIInputImageKey];
                                     [cube setValue:@(lut.dimension) forKey:@"inputCubeDimension"];
                                     [cube setValue:lut.cubeData forKey:@"inputCubeData"];
                                     outputImage = cube.outputImage;

                                      if (intensity < 1.0) {
                                       CIFilter *dissolve =
                                           [CIFilter filterWithName:@"CIDissolveTransition"];
                                       [dissolve setDefaults];
                                       [dissolve setValue:sourceImage forKey:kCIInputImageKey];
                                       [dissolve setValue:outputImage forKey:kCIInputTargetImageKey];
                                        [dissolve setValue:@(intensity) forKey:kCIInputTimeKey];
                                       outputImage = dissolve.outputImage;
                                     }
                                   }

                                    if (!outputImage) {
                                      [strongSelf finishCIRequest:request
                                                            asset:asset
                                                               lut:lut
                                                             error:DSHAVError(@"Core Image produced no LUT output")];
                                     return;
                                   }
                                   outputImage = [outputImage imageByCroppingToRect:sourceImage.extent];
                                   [request finishWithImage:outputImage context:strongSelf.ciContext];
                                 } @catch (NSException *exception) {
                                   NSError *error = DSHAVExceptionError(exception);
                                   if (strongSelf) {
                                     [strongSelf finishCIRequest:request asset:asset lut:lut error:error];
                                   } else {
                                     [request finishWithError:error];
                                   }
                                 }
                               }
                             }];
#pragma clang diagnostic pop
}

- (void)finishCIRequest:(AVAsynchronousCIImageFilteringRequest *)request
                  asset:(AVAsset *)asset
                    lut:(DSHAVLUT *)lut
                  error:(NSError *)error {
  if (!NSThread.isMainThread) {
    dispatch_async(dispatch_get_main_queue(), ^{
      [self finishCIRequest:request asset:asset lut:lut error:error];
    });
    return;
  }
  // Record before finishing the request. Any resulting AVPlayerItem error KVO
  // now runs after the LUT root cause is visible and cannot replace it.
  // A renderer from an unloaded/replaced item may finish late; it must not
  // attach its error to the next generation's state.
  if (self.player.currentItem.asset == asset && self.lut == lut) {
    [self recordError:error isLUT:YES];
  }
  [request finishWithError:error];
}

- (void)applyCompositionPreservingPlayback:(AVVideoComposition *)composition {
  AVPlayerItem *item = self.player.currentItem;
  if (!item) {
    return;
  }

  CMTime position = self.player.currentTime;
  BOOL shouldResume = self.playIntent;
  [self.player pause];
  item.videoComposition = composition;
  if (CMTIME_IS_NUMERIC(position)) {
    [self.player seekToTime:position toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
  }
  self.playIntent = shouldResume;
  if (shouldResume) {
    [self.player play];
  }
}

- (void)cancelPendingLoadWithReason:(NSString *)reason {
  DSHAVLoadRequest *request = self.pendingLoad;
  if (!request) {
    return;
  }
  self.pendingLoad = nil;
  [request.asset cancelLoading];
  [request finishWithInfo:(DSHNativeVideoInfo){0} error:DSHAVError(reason)];
}

- (void)clearCurrentMedia {
  self.playIntent = NO;
  [self.player pause];
  [self removeItemObserver];
  [self.player replaceCurrentItemWithPlayerItem:nil];
  self.playerView.hidden = YES;
  self.duration = 0.0;
  self.width = 0.0;
  self.height = 0.0;
  self.ended = NO;
}

// Called only from the metadata worker after loadValuesAsynchronously completes.
- (NSError *)readMetadataForAsset:(AVURLAsset *)asset
                             path:(NSString *)path
                             info:(DSHNativeVideoInfo *)info {
  memset(info, 0, sizeof(*info));
  for (NSString *key in @[ @"playable", @"duration", @"tracks" ]) {
    NSError *keyError = nil;
    AVKeyValueStatus status = [asset statusOfValueForKey:key error:&keyError];
    if (status != AVKeyValueStatusLoaded) {
      NSString *reason = keyError.localizedDescription ?:
                         [NSString stringWithFormat:@"AVAsset key '%@' was not loaded", key];
      return DSHAVError([NSString stringWithFormat:@"Unable to load %@: %@", path, reason]);
    }
  }

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  BOOL playable = asset.playable;
  CMTime durationTime = asset.duration;
  NSArray<AVAssetTrack *> *tracks = asset.tracks;
#pragma clang diagnostic pop
  if (!playable) {
    return DSHAVError([NSString stringWithFormat:@"File is not a playable video: %@", path]);
  }

  AVAssetTrack *videoTrack = nil;
  for (AVAssetTrack *track in tracks) {
    if ([track.mediaType isEqualToString:AVMediaTypeVideo]) {
      videoTrack = track;
      break;
    }
  }
  if (!videoTrack) {
    return DSHAVError([NSString stringWithFormat:@"Video has no video track: %@", path]);
  }

  double duration = CMTimeGetSeconds(durationTime);
  if (!isfinite(duration) || duration < 0.0) {
    duration = CMTimeGetSeconds(videoTrack.timeRange.duration);
  }
  if (!isfinite(duration) || duration < 0.0) {
    duration = 0.0;
  }

  CGRect transformedBounds = CGRectApplyAffineTransform(
      CGRectMake(0.0, 0.0, videoTrack.naturalSize.width, videoTrack.naturalSize.height),
      videoTrack.preferredTransform);
  info->duration = duration;
  info->width = fabs(transformedBounds.size.width);
  info->height = fabs(transformedBounds.size.height);
  return nil;
}

- (void)loadPath:(NSString *)path
    requestGeneration:(uint64_t)requestGeneration
             callback:(DSHNativeVideoLoadCallback)callback
              context:(void *)context {
  DSHAVLoadRequest *request = [[DSHAVLoadRequest alloc] init];
  request.generation = requestGeneration;
  request.callback = callback;
  request.context = context;

  // Frontend generations are globally monotonic across mounts. Arrival order
  // at this C/ObjC boundary is not authoritative. Reject stale and duplicate
  // requests before touching pending media, playback, or the current error.
  if (self.hasRequestGeneration && requestGeneration <= self.highestRequestGeneration) {
    [request finishWithInfo:(DSHNativeVideoInfo){0}
                      error:DSHAVError(@"Load superseded by an equal or newer frontend generation")];
    return;
  }
  self.hasRequestGeneration = YES;
  self.highestRequestGeneration = requestGeneration;

  [self cancelPendingLoadWithReason:@"Load superseded by a newer request"];
  [self clearError];
  [self clearCurrentMedia];

  if (path.length == 0) {
    NSError *error = DSHAVError(@"Video path is empty");
    [self recordError:error isLUT:NO];
    [request finishWithInfo:(DSHNativeVideoInfo){0} error:error];
    return;
  }

  @try {
    NSURL *url = [NSURL fileURLWithPath:path];
    AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:nil];
    request.asset = asset;
    self.pendingLoad = request;
    __weak DSHAVLoadRequest *weakRequest = request;

    [asset loadValuesAsynchronouslyForKeys:@[ @"playable", @"duration", @"tracks" ]
                         completionHandler:^{
                           // AVFoundation chooses the completion queue. Hop explicitly to
                           // a worker so no status/property read can accidentally run on main.
                           dispatch_async(
                               dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                                 @autoreleasepool {
                                   DSHNativeVideoInfo info = {0};
                                   NSError *metadataError =
                                       [self readMetadataForAsset:asset path:path info:&info];
                                   dispatch_async(dispatch_get_main_queue(), ^{
                                     @autoreleasepool {
                                       DSHAVLoadRequest *strongRequest = weakRequest;
                                       if (!strongRequest || strongRequest.completed) {
                                         return;
                                        }
                                        if (self.pendingLoad != strongRequest ||
                                            strongRequest.generation != self.highestRequestGeneration) {
                                         [strongRequest
                                             finishWithInfo:(DSHNativeVideoInfo){0}
                                                      error:DSHAVError(@"Load superseded by a newer request")];
                                         return;
                                       }

                                       self.pendingLoad = nil;
                                       if (metadataError) {
                                         [self recordError:metadataError isLUT:NO];
                                         [strongRequest finishWithInfo:info error:metadataError];
                                         return;
                                       }

                                       @try {
                                         AVPlayerItem *item = [AVPlayerItem playerItemWithAsset:asset];
                                         if (self.lut) {
                                           item.videoComposition =
                                               [self compositionForAsset:asset lut:self.lut];
                                         }
                                         [self observeItem:item];
                                         [self.player replaceCurrentItemWithPlayerItem:item];
                                         [self updateErrorForObservedItem:item];
                                         self.playIntent = NO;
                                         self.duration = info.duration;
                                         self.width = info.width;
                                         self.height = info.height;
                                         self.ended = NO;
                                         [self updateViewGeometry];
                                         [strongRequest finishWithInfo:info error:nil];
                                       } @catch (NSException *exception) {
                                         NSError *error = DSHAVExceptionError(exception);
                                         [self removeItemObserver];
                                         [self.player replaceCurrentItemWithPlayerItem:nil];
                                         self.playerView.hidden = YES;
                                         [self recordError:error isLUT:NO];
                                         [strongRequest finishWithInfo:(DSHNativeVideoInfo){0}
                                                                 error:error];
                                       }
                                     }
                                   });
                                 }
                               });
                         }];
  } @catch (NSException *exception) {
    if (self.pendingLoad == request) {
      self.pendingLoad = nil;
    }
    [request.asset cancelLoading];
    NSError *error = DSHAVExceptionError(exception);
    [self recordError:error isLUT:NO];
    [request finishWithInfo:(DSHNativeVideoInfo){0} error:error];
  }
}

- (BOOL)playWithError:(NSError **)error {
  if (!self.player.currentItem) {
    if (error) {
      *error = DSHAVError(@"No video is loaded");
    }
    return NO;
  }

  if (self.ended) {
    [self.player seekToTime:kCMTimeZero toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
    self.ended = NO;
  }
  self.playIntent = YES;
  [self.player play];
  return YES;
}

- (void)pause {
  self.playIntent = NO;
  [self.player pause];
}

- (void)seekToSeconds:(double)seconds
             callback:(DSHNativeVideoSeekCallback)callback
              context:(void *)context {
  if (!self.player.currentItem) {
    callback(1, "No video is loaded", context);
    return;
  }

  double target = MAX(0.0, seconds);
  if (self.duration > 0.0) {
    target = MIN(target, self.duration);
  }
  [self.player seekToTime:CMTimeMakeWithSeconds(target, NSEC_PER_SEC)
          toleranceBefore:kCMTimeZero
           toleranceAfter:kCMTimeZero
        completionHandler:^(BOOL finished) {
          void (^completion)(void) = ^{
            if (!finished) {
              callback(1, "Seek was interrupted before completion", context);
              return;
            }
            self.ended = NO;
            callback(0, NULL, context);
          };
          if (NSThread.isMainThread) {
            completion();
          } else {
            dispatch_async(dispatch_get_main_queue(), completion);
          }
        }];
}

- (BOOL)setVolume:(double)volume error:(NSError **)error {
  (void)error;
  self.player.volume = (float)MIN(1.0, MAX(0.0, volume));
  return YES;
}

- (void)setMuted:(BOOL)muted {
  self.player.muted = muted;
}

- (void)unload {
  [self cancelPendingLoadWithReason:@"Load cancelled by unload"];
  [self clearCurrentMedia];
  [self clearError];
}

- (void)detach {
  [self unload];
  self.playerView.hidden = YES;
  [self.playerView removeFromSuperview];
  self.window = nil;
  self.hasVisibleFrame = NO;
  self.requestedStageFrame = CGRectZero;
  self.requestedClipFrame = CGRectZero;
}

- (BOOL)setLUTSize:(uint32_t)size
              bytes:(const uint8_t *)bytes
             length:(size_t)length
          intensity:(double)intensity
        domainMinimum:(const double *)domainMinimum
        domainMaximum:(const double *)domainMaximum
              error:(NSError **)error {
  if (size < 2 || !bytes || !domainMinimum || !domainMaximum) {
    if (error) {
      *error = DSHAVError(@"Invalid LUT dimensions, data, or domain");
    }
    return NO;
  }

  size_t side = (size_t)size;
  if (side > SIZE_MAX / side || side * side > SIZE_MAX / side ||
      side * side * side > SIZE_MAX / 4) {
    if (error) {
      *error = DSHAVError(@"LUT dimensions overflow addressable memory");
    }
    return NO;
  }
  size_t scalarCount = side * side * side * 4;
  if (length != scalarCount || scalarCount > SIZE_MAX / sizeof(float)) {
    if (error) {
      *error = DSHAVError([NSString
          stringWithFormat:@"LUT byte length must be size^3 * 4 (expected %zu, got %zu)",
                           scalarCount, length]);
    }
    return NO;
  }

  double domain[6];
  for (NSUInteger index = 0; index < 3; index++) {
    domain[index] = domainMinimum[index];
    domain[index + 3] = domainMaximum[index];
    if (!isfinite(domainMinimum[index]) || !isfinite(domainMaximum[index]) ||
        domainMaximum[index] <= domainMinimum[index]) {
      if (error) {
        *error = DSHAVError(@"Each LUT domainMax component must be greater than domainMin");
      }
      return NO;
    }
  }

  if (![CIFilter filterWithName:@"CIColorCube"] ||
      ![CIFilter filterWithName:@"CIDissolveTransition"] ||
      ![CIFilter filterWithName:@"CIColorMatrix"]) {
    if (error) {
      *error = DSHAVError(@"Required Core Image LUT filters are unavailable");
    }
    return NO;
  }

  float *cubeScalars = (float *)malloc(scalarCount * sizeof(float));
  if (!cubeScalars) {
    if (error) {
      *error = DSHAVError(@"Unable to allocate the floating-point LUT cube");
    }
    return NO;
  }
  for (size_t index = 0; index < scalarCount; index++) {
    cubeScalars[index] = (float)bytes[index] / 255.0f;
  }

  DSHAVLUT *lut = [[DSHAVLUT alloc] init];
  lut.cubeData = [NSData dataWithBytesNoCopy:cubeScalars
                                     length:scalarCount * sizeof(float)
                               freeWhenDone:YES];
  lut.dimension = size;
  lut.intensity = MIN(1.0, MAX(0.0, intensity));
  lut.domainMinimum = [CIVector vectorWithX:domain[0] Y:domain[1] Z:domain[2]];
  lut.domainMaximum = [CIVector vectorWithX:domain[3] Y:domain[4] Z:domain[5]];

  AVPlayerItem *item = self.player.currentItem;
  if (item) {
    AVVideoComposition *composition = [self compositionForAsset:item.asset lut:lut];
    [self applyCompositionPreservingPlayback:composition];
  }
  self.lut = lut;
  [self clearLUTError];
  return YES;
}

- (BOOL)setLUTIntensity:(double)intensity error:(NSError **)error {
  (void)error;
  if (self.lut) {
    self.lut.intensity = MIN(1.0, MAX(0.0, intensity));
    [self clearLUTError];
  }
  return YES;
}

- (void)clearLUT {
  self.lut = nil;
  if (self.player.currentItem) {
    [self applyCompositionPreservingPlayback:nil];
  }
  [self clearLUTError];
}

- (void)recoverFromLUTError {
  // A delayed recovery from an older UI state must not affect media that has
  // since loaded successfully or undergone another explicit operation.
  if (self.errorMessage.length == 0 || !self.errorIsLut) {
    return;
  }

  CMTime position = self.hasLUTErrorRecoveryState ? self.positionBeforeLUTError : self.player.currentTime;
  BOOL shouldResume =
      self.hasLUTErrorRecoveryState ? self.playIntentBeforeLUTError : self.playIntent;
  if (!CMTIME_IS_NUMERIC(position) || CMTimeCompare(position, kCMTimeZero) < 0) {
    position = kCMTimeZero;
  }

  AVPlayerItem *item = self.player.currentItem;
  // Invalidate captured renderers before touching the item. Any late CI error
  // now fails the self.lut == capturedLUT check and is only finished, not stored.
  self.lut = nil;
  if (!item) {
    [self clearError];
    return;
  }

  BOOL needsNewItem = item.status == AVPlayerItemStatusFailed || item.error != nil;
  [self.player pause];
  self.playIntent = NO;

  if (needsNewItem) {
    AVAsset *asset = item.asset;
    [self removeItemObserver];
    item = [AVPlayerItem playerItemWithAsset:asset];
    [self.player replaceCurrentItemWithPlayerItem:item];
    [self observeItem:item];
  } else {
    item.videoComposition = nil;
  }

  [self.player seekToTime:position toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
  self.ended = NO;
  self.playIntent = shouldResume;
  if (shouldResume) {
    [self.player play];
  } else {
    [self.player pause];
  }

  [self clearError];
  // Catch an immediate failure of the newly created raw item without allowing
  // it to overwrite the LUT error before the recovery snapshot was consumed.
  [self updateErrorForObservedItem:item];
}

- (DSHNativeVideoState)state {
  DSHNativeVideoState state;
  memset(&state, 0, sizeof(state));

  double currentTime = CMTimeGetSeconds(self.player.currentTime);
  state.current_time = isfinite(currentTime) && currentTime >= 0.0 ? currentTime : 0.0;
  state.duration = self.duration;
  state.volume = self.player.volume;
  state.width = self.width;
  state.height = self.height;
  if (self.errorMessage.length > 0) {
    const char *message = self.errorMessage.UTF8String;
    state.error_message = strdup(message ?: "Unknown native video playback error");
  }
  state.is_playing = self.playIntent && !self.ended && self.player.rate != 0.0 ? 1 : 0;
  state.muted = self.player.muted ? 1 : 0;
  state.ended = self.ended ? 1 : 0;
  state.error_is_lut = self.errorIsLut ? 1 : 0;
  return state;
}

@end

static int32_t DSHAVPerform(char **outError,
                            BOOL (^operation)(DSHAVPlayerController *controller, NSError **error)) {
  if (outError) {
    *outError = NULL;
  }

  __block BOOL success = NO;
  __block NSError *error = nil;
  void (^work)(void) = ^{
    @autoreleasepool {
      @try {
        success = operation(DSHAVPlayerController.sharedController, &error);
      } @catch (NSException *exception) {
        success = NO;
        error = DSHAVExceptionError(exception);
      }
    }
  };

  // Tauri may invoke a synchronous command on either the main thread or a
  // worker. Never dispatch_sync to the main queue from the main thread itself.
  if (NSThread.isMainThread) {
    work();
  } else {
    dispatch_sync(dispatch_get_main_queue(), work);
  }

  if (!success && outError) {
    NSString *message = error.localizedDescription ?: @"Unknown native video error";
    const char *utf8 = message.UTF8String;
    *outError = strdup(utf8 ?: "Unknown native video error");
  }
  return success ? 0 : 1;
}

int32_t dsh_av_player_attach(void *nsWindow, char **outError) {
  if (!nsWindow) {
    if (outError) {
      *outError = strdup("NSWindow pointer is null");
    }
    return 1;
  }
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    return [controller attachWindow:(__bridge NSWindow *)nsWindow error:error];
  });
}

int32_t dsh_av_player_detach(char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    (void)error;
    [controller detach];
    return YES;
  });
}

int32_t dsh_av_player_set_frame(double x, double y, double width, double height, double clipX,
                                double clipY, double clipWidth, double clipHeight, char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    double values[] = {x, y, width, height, clipX, clipY, clipWidth, clipHeight};
    BOOL valid = width >= 0.0 && height >= 0.0 && clipWidth >= 0.0 && clipHeight >= 0.0;
    for (NSUInteger index = 0; index < sizeof(values) / sizeof(values[0]); index++) {
      valid = valid && isfinite(values[index]);
    }
    if (!valid) {
      if (error) {
        *error = DSHAVError(@"Stage/clip values must be finite and dimensions non-negative");
      }
      return NO;
    }
    [controller setViewportFrame:CGRectMake(x, y, width, height)
                       clipFrame:CGRectMake(clipX, clipY, clipWidth, clipHeight)];
    return YES;
  });
}

void dsh_av_player_load(const char *filePath, uint64_t requestGeneration,
                        DSHNativeVideoLoadCallback callback, void *context) {
  if (!callback) {
    return;
  }
  // The Rust CString is released on return, so copy it before any dispatch.
  NSString *path = filePath ? [NSString stringWithUTF8String:filePath] : nil;
  if (!path) {
    callback(1, NULL, "Video path is null or not valid UTF-8", context);
    return;
  }

  void (^work)(void) = ^{
    @autoreleasepool {
      @try {
        [DSHAVPlayerController.sharedController loadPath:path
                                       requestGeneration:requestGeneration
                                                callback:callback
                                                 context:context];
      } @catch (NSException *exception) {
        NSError *error = DSHAVExceptionError(exception);
        callback(1, NULL, error.localizedDescription.UTF8String, context);
      }
    }
  };
  if (NSThread.isMainThread) {
    work();
  } else {
    // Starting a load must not synchronously wait for main; the command awaits
    // the one-shot callback while metadata loading proceeds in the background.
    dispatch_async(dispatch_get_main_queue(), work);
  }
}

int32_t dsh_av_player_play(char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    return [controller playWithError:error];
  });
}

int32_t dsh_av_player_pause(char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    (void)error;
    [controller pause];
    return YES;
  });
}

void dsh_av_player_seek(double seconds, DSHNativeVideoSeekCallback callback, void *context) {
  if (!callback) {
    return;
  }
  void (^work)(void) = ^{
    @autoreleasepool {
      @try {
        if (!isfinite(seconds)) {
          callback(1, "Seek position must be finite", context);
          return;
        }
        [DSHAVPlayerController.sharedController seekToSeconds:seconds callback:callback context:context];
      } @catch (NSException *exception) {
        NSError *error = DSHAVExceptionError(exception);
        callback(1, error.localizedDescription.UTF8String, context);
      }
    }
  };
  if (NSThread.isMainThread) {
    work();
  } else {
    dispatch_async(dispatch_get_main_queue(), work);
  }
}

int32_t dsh_av_player_set_volume(double volume, char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    if (!isfinite(volume)) {
      if (error) {
        *error = DSHAVError(@"Volume must be finite");
      }
      return NO;
    }
    return [controller setVolume:volume error:error];
  });
}

int32_t dsh_av_player_set_muted(bool muted, char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    (void)error;
    [controller setMuted:muted];
    return YES;
  });
}

int32_t dsh_av_player_unload(char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    (void)error;
    [controller unload];
    return YES;
  });
}

int32_t dsh_av_player_get_state(DSHNativeVideoState *outState, char **outError) {
  if (outState) {
    memset(outState, 0, sizeof(*outState));
  }
  if (!outState) {
    if (outError) {
      *outError = strdup("State output pointer is null");
    }
    return 1;
  }
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    (void)error;
    *outState = [controller state];
    return YES;
  });
}

int32_t dsh_av_player_set_lut(uint32_t size, const uint8_t *data, size_t dataLength,
                              double intensity, const double *domainMinimum,
                              const double *domainMaximum, char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    if (!isfinite(intensity)) {
      if (error) {
        *error = DSHAVError(@"LUT intensity must be finite");
      }
      return NO;
    }
    return [controller setLUTSize:size
                            bytes:data
                           length:dataLength
                        intensity:intensity
                    domainMinimum:domainMinimum
                    domainMaximum:domainMaximum
                            error:error];
  });
}

int32_t dsh_av_player_clear_lut(char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    (void)error;
    [controller clearLUT];
    return YES;
  });
}

int32_t dsh_av_player_set_lut_intensity(double intensity, char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    if (!isfinite(intensity)) {
      if (error) {
        *error = DSHAVError(@"LUT intensity must be finite");
      }
      return NO;
    }
    return [controller setLUTIntensity:intensity error:error];
  });
}

int32_t dsh_av_player_recover_from_lut_error(char **outError) {
  return DSHAVPerform(outError, ^BOOL(DSHAVPlayerController *controller, NSError **error) {
    (void)error;
    [controller recoverFromLUTError];
    return YES;
  });
}

void dsh_av_player_free_error(char *error) {
  free(error);
}
