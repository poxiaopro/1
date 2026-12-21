// Minimal arm64 declarations for the public system APIs used by this build.
// Use the platform headers instead when building with Xcode.
#if __has_include(<UIKit/UIKit.h>)
#import <UIKit/UIKit.h>
#import <Security/Security.h>
#import <WebKit/WebKit.h>
#else
typedef _Bool BOOL;
typedef long NSInteger;
typedef unsigned long NSUInteger;
typedef struct CGPoint {double x,y;} CGPoint;
typedef struct CGSize {double width,height;} CGSize;
typedef struct CGRect {CGPoint origin; CGSize size;} CGRect;
typedef struct UIEdgeInsets {double top,left,bottom,right;} UIEdgeInsets;
typedef NSInteger WKNavigationActionPolicy;
#define WKNavigationActionPolicyAllow 1
#define WKNavigationActionPolicyCancel 0
#define NSUTF8StringEncoding 4
#define nil ((id)0)
#define YES ((_Bool)1)
#define NO ((_Bool)0)
#define NSDocumentDirectory 9
#define NSLibraryDirectory 5
#define NSDataWritingWithoutOverwriting 2
#define NSUserDomainMask 1
#define UIViewAutoresizingFlexibleWidth 2
#define UIViewAutoresizingFlexibleHeight 16
@class NSString, NSURL, NSData, NSError, NSDictionary, NSArray;
__attribute__((objc_root_class))
@interface NSObject { Class isa; }
+(instancetype)alloc;
+(instancetype)new;
+(Class)class;
-(instancetype)init;
-(BOOL)isKindOfClass:(Class)c;
@end
@interface NSString:NSObject
+(instancetype)stringWithFormat:(NSString*)fmt,...;
+(instancetype)stringWithContentsOfFile:(NSString*)p encoding:(NSUInteger)e error:(NSError**)error;
-(instancetype)initWithData:(NSData*)d encoding:(NSUInteger)e;
-(NSData*)dataUsingEncoding:(NSUInteger)e;
-(NSString*)stringByAppendingPathComponent:(NSString*)p;
-(NSString*)stringByAppendingString:(NSString*)s;
-(BOOL)writeToFile:(NSString*)file atomically:(BOOL)a encoding:(NSUInteger)e error:(NSError**)err;
-(BOOL)isEqualToString:(NSString*)s;
-(BOOL)containsString:(NSString*)s;
-(BOOL)hasPrefix:(NSString*)s;
-(unsigned short)characterAtIndex:(NSUInteger)index;
@property(readonly) NSUInteger length;
@end
@interface NSDictionary:NSObject
+(instancetype)dictionaryWithObjects:(const id[])objects forKeys:(const id[])keys count:(NSUInteger)count;
-(id)objectForKeyedSubscript:(id)key;
@end
@interface NSArray:NSObject
+(instancetype)arrayWithObject:(id)item;
@property(readonly)id firstObject;
@end
extern NSArray *NSSearchPathForDirectoriesInDomains(NSUInteger,NSUInteger,BOOL);
extern NSString *NSTemporaryDirectory(void);
@interface NSUUID:NSObject
+(instancetype)UUID;
@property(readonly)NSString *UUIDString;
@end
typedef const void *CFDictionaryRef;
typedef const void *CFTypeRef;
extern const void * const kSecClass, * const kSecClassGenericPassword, * const kSecAttrService, * const kSecAttrAccount;
extern const void * const kSecAttrAccessible, * const kSecAttrAccessibleWhenUnlockedThisDeviceOnly, * const kSecValueData;
extern const void * const kSecReturnData, * const kCFBooleanTrue;
extern int SecItemAdd(CFDictionaryRef, CFTypeRef*);
extern int SecItemCopyMatching(CFDictionaryRef, CFTypeRef*);
extern int SecItemDelete(CFDictionaryRef);
extern int SecItemUpdate(CFDictionaryRef, CFDictionaryRef);
@interface NSData:NSObject
-(instancetype)initWithBase64EncodedString:(NSString*)string options:(NSUInteger)options;
-(BOOL)writeToFile:(NSString*)path options:(NSUInteger)opt error:(NSError**)error;
@property(readonly)NSUInteger length;
@end
@interface NSBundle:NSObject
+(instancetype)mainBundle;
-(NSString*)pathForResource:(NSString*)name ofType:(NSString*)type;
@end
@interface NSFileManager:NSObject
+(instancetype)defaultManager;
-(BOOL)removeItemAtPath:(NSString*)path error:(NSError**)error;
-(BOOL)createDirectoryAtPath:(NSString*)path withIntermediateDirectories:(BOOL)parents attributes:(NSDictionary*)attr error:(NSError**)error;
-(BOOL)fileExistsAtPath:(NSString*)path;
@end
@interface NSOperationQueue:NSObject
+(instancetype)mainQueue;
-(void)addOperationWithBlock:(void(^)(void))block;
@end
@interface NSURL:NSObject
+(instancetype)fileURLWithPath:(NSString*)path;
+(instancetype)URLWithString:(NSString*)s;
@property(readonly)NSString *scheme,*host,*user,*password,*query,*fragment,*absoluteString;
@end
@interface NSURLRequest:NSObject
@property(readonly)NSURL *URL;
@end
@interface NSMutableURLRequest:NSURLRequest
+(instancetype)requestWithURL:(NSURL*)url;
@property(copy)NSString *HTTPMethod;
@property(copy)NSData *HTTPBody;
@property double timeoutInterval;
-(void)setValue:(NSString*)value forHTTPHeaderField:(NSString*)field;
@end
@interface NSURLResponse:NSObject @end
@interface NSHTTPURLResponse:NSURLResponse
@property(readonly)NSInteger statusCode;
@end
@interface NSURLSessionTask:NSObject
-(void)resume;
-(void)cancel;
@end
@interface NSURLSessionDataTask:NSURLSessionTask @end
@interface NSURLSessionConfiguration:NSObject
+(instancetype)ephemeralSessionConfiguration;
@end
@protocol NSURLSessionTaskDelegate @end
@interface NSURLSession:NSObject
+(instancetype)sessionWithConfiguration:(NSURLSessionConfiguration*)cfg delegate:(id)d delegateQueue:(NSOperationQueue*)q;
-(NSURLSessionDataTask*)dataTaskWithRequest:(NSURLRequest*)r completionHandler:(void(^)(NSData*,NSURLResponse*,NSError*))cb;
@end
@interface UIResponder:NSObject @end
@interface UISelectionFeedbackGenerator:NSObject
-(void)selectionChanged;
@end
@interface UIScreen:NSObject
+(instancetype)mainScreen;
@property(readonly)CGRect bounds;
@end
@interface UIColor:NSObject
+(instancetype)colorWithRed:(double)r green:(double)g blue:(double)b alpha:(double)a;
@end
@interface UIView:UIResponder
-(instancetype)initWithFrame:(CGRect)f;
@property CGRect frame;
@property(readonly)CGRect bounds;
@property(readonly)UIEdgeInsets safeAreaInsets;
@property(nonatomic,strong)UIColor *backgroundColor;
@property NSUInteger autoresizingMask;
-(void)addSubview:(UIView*)v;
@end
@interface UIViewController:UIResponder
-(void)setNeedsStatusBarAppearanceUpdate;
@property(nonatomic,strong)UIView *view;
-(void)viewDidLoad;
-(void)viewDidLayoutSubviews;
@property(nonatomic) BOOL modalInPresentation;
@property(readonly) UIViewController *presentedViewController;
-(void)presentViewController:(UIViewController*)controller animated:(BOOL)flag completion:(void(^)(void))completion;
@end
@protocol UIDocumentPickerDelegate @end
@interface UIDocumentPickerViewController:UIViewController
-(instancetype)initForExportingURLs:(NSArray*)urls asCopy:(BOOL)copy;
@property(nonatomic,weak)id delegate;
@end
@interface UIWindow:UIView
@property(nonatomic,strong)UIViewController *rootViewController;
-(void)makeKeyAndVisible;
@end
@interface UIApplication:UIResponder @end
@protocol UIApplicationDelegate @end
extern int UIApplicationMain(int,char**,NSString*,NSString*);
@protocol WKScriptMessageHandlerWithReply @end
@protocol WKNavigationDelegate @end
@interface WKContentWorld:NSObject
+(instancetype)pageWorld;
@end
@interface WKUserContentController:NSObject
-(void)addScriptMessageHandlerWithReply:(id)handler contentWorld:(WKContentWorld*)world name:(NSString*)name;
@end
@interface WKWebsiteDataStore:NSObject
+(instancetype)nonPersistentDataStore;
@end
@interface WKWebViewConfiguration:NSObject
@property(nonatomic,strong)WKWebsiteDataStore *websiteDataStore;
@property(nonatomic,strong)WKUserContentController *userContentController;
@end
@interface WKWebView:UIView
-(instancetype)initWithFrame:(CGRect)frame configuration:(WKWebViewConfiguration*)configuration;
@property(nonatomic,weak)id navigationDelegate;
@property(nonatomic)BOOL allowsLinkPreview;
@property(nonatomic,getter=isOpaque)BOOL opaque;
-(id)loadHTMLString:(NSString*)source baseURL:(NSURL*)url;
@end
@interface WKFrameInfo:NSObject
@property(readonly,getter=isMainFrame)BOOL mainFrame;
@end
@interface WKScriptMessage:NSObject
@property(readonly)id body;
@property(readonly)WKFrameInfo *frameInfo;
@end
@interface WKNavigationAction:NSObject
@property(readonly)WKFrameInfo *targetFrame;
@property(readonly)NSURLRequest *request;
@end
#endif
