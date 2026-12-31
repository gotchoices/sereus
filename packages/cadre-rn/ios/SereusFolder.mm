// The Sereus folder's TurboModule on iOS: the interface React Native's codegen generates from
// src/native/NativeSereusFolder.ts, forwarding to SereusFolderCore (Swift), which does the work.

#import <CadreRnSpec/CadreRnSpec.h>
#import <React/RCTUtils.h>
#import "SerfabCadreRn-Swift.h"

@interface SereusFolder : NSObject <NativeSereusFolderSpec>
@end

@implementation SereusFolder {
  SereusFolderCore *_core;
}

RCT_EXPORT_MODULE()

- (instancetype)init {
  if (self = [super init]) {
    _core = [SereusFolderCore new];
  }
  return self;
}

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:(const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<facebook::react::NativeSereusFolderSpecJSI>(params);
}

/// Settle a promise from a Swift completion: the value, or the error as a rejection.
static void settle(RCTPromiseResolveBlock resolve, RCTPromiseRejectBlock reject, id value, NSError *error) {
  if (error) {
    reject(@"E_SEREUS_FOLDER", error.localizedDescription, error);
  } else {
    resolve(value ?: [NSNull null]);
  }
}

- (void)accessState:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_core accessState:^(NSString *state) { resolve(state); }];
}

- (void)folderName:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_core folderName:^(NSString *name) { resolve(name ?: [NSNull null]); }];
}

// An app cannot write outside its own container before the person grants a folder.
- (void)prepareDefault:(NSString *)folderName markerName:(NSString *)markerName markerText:(NSString *)markerText resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  resolve(@NO);
}

- (void)pick:(NSString *)defaultFolderName resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  dispatch_async(dispatch_get_main_queue(), ^{
    UIViewController *controller = RCTPresentedViewController();
    if (!controller) {
      reject(@"E_SEREUS_FOLDER", @"No view controller to present the picker from", nil);
      return;
    }
    [self->_core pickFrom:controller completion:^(NSString *name, NSError *error) { settle(resolve, reject, name, error); }];
  });
}

- (void)forget:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_core forget:^{ resolve(nil); }];
}

- (void)listFiles:(NSString *)kind resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_core list:kind completion:^(NSArray<NSString *> *names, NSError *error) { settle(resolve, reject, names, error); }];
}

- (void)readFile:(NSString *)kind name:(NSString *)name maxBytes:(double)maxBytes resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_core read:kind name:name maxBytes:(NSInteger)maxBytes completion:^(NSString *text, NSError *error) { settle(resolve, reject, text, error); }];
}

- (void)createFile:(NSString *)kind name:(NSString *)name text:(NSString *)text resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_core create:kind name:name text:text completion:^(NSNumber *created, NSError *error) { settle(resolve, reject, created, error); }];
}

- (void)removeFile:(NSString *)kind name:(NSString *)name resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_core remove:kind name:name completion:^(NSError *error) { settle(resolve, reject, nil, error); }];
}

@end
