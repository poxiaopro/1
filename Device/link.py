"""Build the arm64 executable using public ABI declarations and LLD or Apple's linker."""
from pathlib import Path
from subprocess import run
from sys import argv, platform
import shutil
import json
out=Path(argv[1]).resolve()
out.mkdir(exist_ok=True, parents=True)
linker=shutil.which('ld64.lld')
if not linker:
    if platform!='darwin':raise SystemExit('ld64.lld is required on Linux')
    linker='/usr/bin/ld'
print('Mach-O linker:',linker,flush=True)
run(['clang','-target','arm64-apple-ios17.0','-Oz','-fobjc-arc','-fblocks','-Werror','-Wall','-Wno-incompatible-sysroot','-c','main.m','-o',out/'main.o'],check=True)
# Text-based dylib import libraries for APIs actually used in main.m.
# These are link inputs only. No system library or SDK is embedded.
def framework(name):
    return '/System/Library/Frameworks/'+name+'.framework/'+name
libs = {
    framework("UIKit"): (["UISelectionFeedbackGenerator","UIDocumentPickerViewController","UIColor","UIResponder","UIScreen","UIViewController","UIWindow"],["_UIApplicationMain"]),
    framework("WebKit"): (["WKContentWorld","WKWebView","WKWebViewConfiguration","WKWebsiteDataStore"],[]),
    framework("Foundation"): (["NSUUID","NSData","NSArray","NSBundle","NSDictionary","NSFileManager","NSHTTPURLResponse","NSMutableURLRequest","NSOperationQueue","NSString","NSURL","NSURLSession","NSURLSessionConfiguration"],["_NSSearchPathForDirectoriesInDomains","_NSTemporaryDirectory"]),
    framework("CoreFoundation"): ([],["___CFConstantStringClassReference","_kCFBooleanTrue"]),
    framework("Security"): ([],["_kSecClass","_kSecClassGenericPassword","_kSecAttrService","_kSecAttrAccount","_kSecAttrAccessible","_kSecAttrAccessibleWhenUnlockedThisDeviceOnly","_kSecValueData","_kSecReturnData","_SecItemAdd","_SecItemCopyMatching","_SecItemDelete","_SecItemUpdate"]),
    "/usr/lib/libobjc.A.dylib": (["NSObject"],"""__objc_empty_cache _objc_alloc _objc_autoreleasePoolPop _objc_autoreleasePoolPush _objc_msgSend _objc_msgSendSuper2 _objc_release _objc_retain _objc_retainAutoreleaseReturnValue _objc_retainAutoreleasedReturnValue _objc_setProperty_nonatomic_copy _objc_storeStrong _objc_unsafeClaimAutoreleasedReturnValue _objc_retainBlock _objc_retainAutorelease _objc_autoreleaseReturnValue _objc_opt_class _objc_opt_isKindOfClass _objc_alloc_init _objc_opt_new _objc_claimAutoreleasedReturnValue ___objc_personality_v0""".split()+
        [f'_objc_{op}_x{n}' for op in ('retain','release') for n in (*range(16), *range(19,29))]),
    "/usr/lib/libSystem.B.dylib": ([],["__Unwind_Resume","__Block_object_assign","__Block_object_dispose","__NSConcreteStackBlock","__NSConcreteGlobalBlock","___stack_chk_guard","___stack_chk_fail","_memcpy","_memset","dyld_stub_binder"])
}
stubs=[]
for lib,(classes,syms) in libs.items():
    tbd=out/(Path(lib).name+'.tbd')
    exports="--- !tapi-tbd\ntbd-version: 4\ntargets: [ arm64-ios ]\ninstall-name: '"+lib+"'\nexports:\n  - targets: [ arm64-ios ]\n"
    if classes:exports+='    objc-classes: '+json.dumps(classes)+'\n'
    if syms:exports+='    symbols: '+json.dumps(sorted(set(syms)))+'\n'
    tbd.write_text(exports+'...\n')
    stubs.append(tbd)
run([linker,'-arch','arm64','-platform_version','ios','17.0','17.0','-pie','-no_adhoc_codesign','-no_fixup_chains','-dead_strip','-o',out/'PocketLab',out/'main.o',*stubs],check=True)
