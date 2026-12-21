#import "api.h"

typedef void (^Answer)(id,NSString*);
@interface StudioController : UIViewController <UIDocumentPickerDelegate,WKNavigationDelegate,WKScriptMessageHandlerWithReply,NSURLSessionTaskDelegate>
@property(nonatomic,strong) WKWebView *browser;
@property(nonatomic,strong) NSURLSession *session;
@property(nonatomic,strong) NSURLSessionDataTask *task;
@property(nonatomic,copy) NSString *taskId;
@property(nonatomic,copy) NSString *file;
@property(nonatomic) BOOL initial;
@property(nonatomic) BOOL light;
@property(nonatomic,copy) Answer exportReply;
@property(nonatomic,copy) NSString *exportFolder;
@end

static NSString *Text(id x) {return [x isKindOfClass:[NSString class]] ? x : @"";}
static NSString *Read(NSString *path) {
    return [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:0];
}

@implementation StudioController
- (NSInteger)preferredStatusBarStyle { return self.light ? 3 : 1; }
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor colorWithRed:0.035 green:0.063 blue:0.11 alpha:1];
    self.file = [NSSearchPathForDirectoriesInDomains(NSDocumentDirectory,NSUserDomainMask,YES).firstObject stringByAppendingPathComponent:@"index.html"];
    self.session = [NSURLSession sessionWithConfiguration:[NSURLSessionConfiguration ephemeralSessionConfiguration]
                                                 delegate:self delegateQueue:[NSOperationQueue mainQueue]];
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
    [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:[WKContentWorld pageWorld] name:@"studio"];
    self.browser = [[WKWebView alloc] initWithFrame:self.view.bounds configuration:config];
    self.browser.opaque = NO;
    self.browser.backgroundColor = self.view.backgroundColor;
    self.browser.allowsLinkPreview = NO;
    self.browser.navigationDelegate = self;
    [self.view addSubview:self.browser];
    [self openStudio];
}
- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    UIEdgeInsets safe = self.view.safeAreaInsets;
    CGRect rect = self.view.bounds;
    rect.origin.x += safe.left;
    rect.origin.y += safe.top;
    rect.size.width -= safe.left + safe.right;
    rect.size.height -= safe.top + safe.bottom;
    self.browser.frame = rect;
}
- (void)openStudio {
    self.initial = YES;
    NSString *html = Read([[NSBundle mainBundle] pathForResource:@"studio" ofType:@"html"]);
    [self.browser loadHTMLString:html baseURL:nil];
}
- (void)cancelTask {
    [self.task cancel];
    self.task = nil;
    self.taskId = nil;
}
- (void)webViewWebContentProcessDidTerminate:(WKWebView*)web {
    [self cancelTask];
    [self openStudio];
}
- (void)webView:(WKWebView*)web decidePolicyForNavigationAction:(WKNavigationAction*)action decisionHandler:(void(^)(WKNavigationActionPolicy))handler {
    NSString *url = action.request.URL.absoluteString;
    BOOL local = [url isEqualToString:@"about:blank"] || [url isEqualToString:@"about:srcdoc"] || !url.length;
    BOOL main = action.targetFrame.isMainFrame;
    BOOL allowed = local && action.targetFrame && (!main || self.initial);
    if (allowed && main) self.initial = NO;
    handler(allowed ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}
- (void)URLSession:(NSURLSession*)session task:(NSURLSessionTask*)task willPerformHTTPRedirection:(NSHTTPURLResponse*)response newRequest:(NSURLRequest*)request completionHandler:(void(^)(NSURLRequest*))completion {
    completion(nil);
}
- (void)finishExport:(BOOL)saved {
    Answer reply = self.exportReply;
    self.exportReply = nil;
    if (self.exportFolder) {
        [[NSFileManager defaultManager] removeItemAtPath:self.exportFolder error:0];
        self.exportFolder = nil;
    }
    if (reply) reply(saved ? @"saved" : @"cancelled",nil);
}
- (void)documentPicker:(UIDocumentPickerViewController*)controller didPickDocumentsAtURLs:(NSArray*)urls {
    [self finishExport:urls.firstObject != nil];
}
- (void)documentPickerWasCancelled:(UIDocumentPickerViewController*)controller {
    [self finishExport:NO];
}
- (void)saveCopy:(NSDictionary*)args reply:(Answer)reply {
    NSString *stem = Text(args[@"stem"]);
    NSString *html = Text(args[@"html"]);
    BOOL archive = [Text(args[@"format"]) isEqualToString:@"zip"];
    BOOL local = [Text(args[@"destination"]) isEqualToString:@"local"];
    if (!stem.length || stem.length > 60 || [stem hasPrefix:@"."] || [stem containsString:@"/"] ||
        [stem containsString:@":"] || [stem containsString:@"\\"] || !html.length || html.length > 4000000) {
        reply(nil,@"文件名或内容无效。");return;
    }
    if (self.exportReply || self.presentedViewController) {reply(nil,@"请先完成上次保存。");return;}
    NSString *name = [stem stringByAppendingString:(archive ? @".zip" : @".html")];
    NSFileManager *files = [NSFileManager defaultManager];
    NSString *dir = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory,NSUserDomainMask,YES).firstObject;
    if (!local) {
        dir = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID UUID].UUIDString];
        if (![files createDirectoryAtPath:dir withIntermediateDirectories:NO attributes:nil error:0]) {
            reply(nil,@"无法准备导出，请尝试保存到本机。");return;
        }
    }
    NSString *path = [dir stringByAppendingPathComponent:name];
    NSData *data = archive ? [[NSData alloc] initWithBase64EncodedString:html options:0] : [html dataUsingEncoding:NSUTF8StringEncoding];
    if (![data writeToFile:path options:NSDataWritingWithoutOverwriting error:0]) {
        if (!local) [files removeItemAtPath:dir error:0];
        reply(nil,local && [files fileExistsAtPath:path] ? @"文件已存在，请换个名字。" : @"保存失败，请检查文件名和剩余空间。");return;
    }
    if (local) {reply(@"saved",nil);return;}
    NSArray *urls = [NSArray arrayWithObject:[NSURL fileURLWithPath:path]];
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForExportingURLs:urls asCopy:YES];
    picker.delegate = self;
    picker.modalInPresentation = YES;
    self.exportReply = reply;
    self.exportFolder = dir;
    [self presentViewController:picker animated:YES completion:nil];
}
// Only the app's top frame may reach this method. No shared access group or iCloud sync.
#define CFID(x) ((__bridge id)(x))
- (void)credentials:(NSString*)op args:(NSDictionary*)args reply:(Answer)reply {
    NSDictionary *key = @{CFID(kSecClass):CFID(kSecClassGenericPassword), CFID(kSecAttrService):@"PocketLab.model", CFID(kSecAttrAccount):@"active"};
    int status;
    if ([op isEqualToString:@"loadProfile"]) {
        NSDictionary *query = @{CFID(kSecClass):CFID(kSecClassGenericPassword), CFID(kSecAttrService):@"PocketLab.model", CFID(kSecAttrAccount):@"active", CFID(kSecReturnData):CFID(kCFBooleanTrue)};
        CFTypeRef raw = 0;
        status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &raw);
        NSData *data = (__bridge_transfer NSData*)raw;
        if (status==0 && data) reply([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding],nil);
        else reply(@"",nil);
        return;
    }
    NSString *json = Text(args[@"value"]);
    if (!json.length) {
        status = SecItemDelete((__bridge CFDictionaryRef)key);
        if (status==-25300) status=0;
    } else {
        NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
        NSDictionary *item = @{CFID(kSecClass):CFID(kSecClassGenericPassword), CFID(kSecAttrService):@"PocketLab.model", CFID(kSecAttrAccount):@"active", CFID(kSecValueData):data, CFID(kSecAttrAccessible):CFID(kSecAttrAccessibleWhenUnlockedThisDeviceOnly)};
        status = SecItemAdd((__bridge CFDictionaryRef)item,0);
        if (status==-25299) {
            NSDictionary *change = @{CFID(kSecValueData):data};
            status = SecItemUpdate((__bridge CFDictionaryRef)key,(__bridge CFDictionaryRef)change);
        }
    }
    if (status) reply(nil,@"钥匙串操作失败，请检查签名权限。");
    else reply(@"ok",nil);
}
- (void)userContentController:(WKUserContentController*)controller didReceiveScriptMessage:(WKScriptMessage*)message replyHandler:(Answer)reply {
    if (!message.frameInfo.isMainFrame || ![message.body isKindOfClass:[NSDictionary class]]) {
        reply(nil,@"仅允许工作区操作"); return;
    }
    NSDictionary *args = message.body;
    NSString *op = Text(args[@"op"]);
    if ([op isEqualToString:@"appearance"]) {
        self.light = [Text(args[@"style"]) isEqualToString:@"light"];
        self.view.backgroundColor = self.light ? [UIColor colorWithRed:0.957 green:0.961 blue:0.980 alpha:1] : [UIColor colorWithRed:0.043 green:0.055 blue:0.082 alpha:1];
        self.browser.backgroundColor = self.view.backgroundColor;
        [self setNeedsStatusBarAppearanceUpdate];
        reply(@"ok",nil);return;
    }
    if ([op isEqualToString:@"haptic"]) {[[UISelectionFeedbackGenerator new] selectionChanged];reply(@"ok",nil);return;}
    if ([op isEqualToString:@"loadProfile"] || [op isEqualToString:@"storeProfile"]) {
        [self credentials:op args:args reply:reply]; return;
    }
    if ([op isEqualToString:@"loadWorkspace"] || [op isEqualToString:@"storeWorkspace"]) {
        NSString *library = NSSearchPathForDirectoriesInDomains(NSLibraryDirectory,NSUserDomainMask,YES).firstObject;
        NSString *file = [library stringByAppendingPathComponent:@"PocketLab-projects.json"];
        if ([op isEqualToString:@"loadWorkspace"]) {
            if (![[NSFileManager defaultManager] fileExistsAtPath:file]) { reply(@"",nil); return; }
            NSString *saved = Read(file);
            if (saved.length) reply(saved,nil); else reply(nil,@"无法读取本机项目库。");
        } else {
            NSString *json = Text(args[@"value"]);
            if (!json.length || json.length>16000000) {reply(nil,@"工作区超过容量，请先导出并整理项目。");return;}
            if ([json writeToFile:file atomically:YES encoding:NSUTF8StringEncoding error:0]) reply(@"saved",nil);
            else reply(nil,@"无法写入本机，请检查剩余空间。");
        }
        return;
    }
    if ([op isEqualToString:@"saveCopy"]) { [self saveCopy:args reply:reply];return; }
    if ([op isEqualToString:@"read"]) {
        if (![[NSFileManager defaultManager] fileExistsAtPath:self.file]) {reply(@"",nil);return;}
        NSString *value = Read(self.file);
        if (value && value.length <= 150000) reply(value,nil);
        else reply(nil,@"文件过大或无法读取，请先在「文件」中备份并移出 index.html。");
        return;
    }
    NSString *requestId = Text(args[@"requestId"]);
    if ([op isEqualToString:@"cancel"]) {
        if (!args[@"requestId"] || (requestId.length && [self.taskId isEqualToString:requestId])) [self cancelTask];
        reply(@"ok",nil);return;
    }
    if (![op isEqualToString:@"ask"] || self.task) {reply(nil,@"请求不可用");return;}
    NSURL *url = [NSURL URLWithString:Text(args[@"address"])];
    NSString *key = Text(args[@"key"]);
    NSString *body = Text(args[@"body"]);
    BOOL plain = [url.scheme isEqualToString:@"http"];
    if (plain && ![url.absoluteString isEqualToString:Text(args[@"confirmedHTTP"])]) {
        reply(nil,@"本次任务未确认该 HTTP 网关，请重新发起。");return;
    }
    if ((!plain && ![url.scheme isEqualToString:@"https"]) || !url.host.length || url.user || url.password || url.fragment ||
        !key.length || key.length > 4096 || !body.length || body.length > 3000000) {
        reply(nil,@"请检查网关地址、密钥和请求大小");return;
    }
    for (NSUInteger i = 0; i < key.length; i++) {
        unsigned short ch = [key characterAtIndex:i];
        if (ch < 0x21 || ch > 0x7E) {reply(nil,@"密钥含空白或非法字符。");return;}
    }
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.timeoutInterval = 120;
    req.HTTPMethod = @"POST";
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    [req setValue:[@"Bearer " stringByAppendingString:key] forHTTPHeaderField:@"Authorization"];
    req.HTTPBody = [body dataUsingEncoding:NSUTF8StringEncoding];
    __block NSURLSessionDataTask *task = nil;
    task = [self.session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        [[NSOperationQueue mainQueue] addOperationWithBlock:^{
            if (self.task == task) {
                self.task = nil;
                self.taskId = nil;
            }
            task = nil;
            NSInteger status = [response isKindOfClass:[NSHTTPURLResponse class]] ? [(NSHTTPURLResponse*)response statusCode] : 0;
            if (error || !status) {reply(nil,@"连接失败。请检查网关地址、端口、网络和 iOS 本地网络权限。");return;}
            if (status >= 300 && status < 400) {reply(nil,@"网关要求跳转。为避免转发密钥，请直接填写最终接口地址。");return;}
            if (status == 401 || status == 403) {reply(nil,@"模型服务拒绝访问，请检查 API Key 和模型权限（401 / 403）。");return;}
            if (status == 404) {reply(nil,@"接口不存在（404）。请核对服务商的 Chat Completions 完整地址和模型 ID。");return;}
            if (status < 200 || status >= 300) {reply(nil,[NSString stringWithFormat:@"接口返回 HTTP %ld。请检查地址、密钥和模型。",(long)status]);return;}
            if (data.length > 2000000) {reply(nil,@"模型响应过大");return;}
            NSString *result = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
            if (result) reply(result,nil); else reply(nil,@"响应格式错误");
        }];
    }];
    self.taskId = requestId;
    self.task = task;
    [task resume];
}
@end

@interface PocketDelegate : UIResponder <UIApplicationDelegate>
@property(nonatomic,strong) UIWindow *window;
@end
@implementation PocketDelegate
- (BOOL)application:(UIApplication*)application didFinishLaunchingWithOptions:(NSDictionary*)options {
    self.window = [[UIWindow alloc] initWithFrame:[UIScreen mainScreen].bounds];
    self.window.rootViewController = [StudioController new];
    [self.window makeKeyAndVisible];
    return YES;
}
@end
int main(int argc,char** argv) {
    @autoreleasepool { return UIApplicationMain(argc,argv,nil,@"PocketDelegate"); }
}
