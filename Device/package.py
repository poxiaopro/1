from pathlib import Path
from subprocess import run
from zipfile import ZipFile, ZIP_DEFLATED
from shutil import copyfile, rmtree
import json,plistlib,os,hashlib
os.chdir(Path(__file__).parent)
out=Path('../dist/device')
run(['python3','link.py',out],check=True)
app=out/'Payload/PocketLab.app'
if app.exists():rmtree(app)
app.mkdir(parents=True)
copyfile(out/'PocketLab',app/'PocketLab')
(app/'PocketLab').chmod(0o755)
run(['node','ui-build.mjs'],check=True)
copyfile(out/'studio.html',app/'studio.html')
copyfile(out/'Components.txt',app/'Components.txt')
for name in ('LICENSE','NOTICE.md'):
    copyfile('../Engine/upstream/'+name,app/name)
icons=[]
for size,mult in ((60,2),(60,3),(76,2),(83.5,2)):
    width=int(size*mult)
    name=f'Pocket{size}@{mult}x.png'
    run(['rsvg-convert','-w',str(width),'-h',str(width),'icon.svg','-o',str(out/'icon.png')], check=True)
    run(['convert',str(out/'icon.png'),'-alpha','off','-strip','PNG24:'+str(app/name)], check=True)
    icons.append(name)
meta=dict(CFBundleName='PocketLab',CFBundleDisplayName='PocketLab',CFBundleExecutable='PocketLab',
    CFBundleVersion='7',CFBundleShortVersionString='0.3.0',CFBundleIdentifier='io.pocketlab.demo.local',
    CFBundleDevelopmentRegion='zh_CN',CFBundlePackageType='APPL',CFBundleInfoDictionaryVersion='6.0',
    CFBundleSupportedPlatforms=['iPhoneOS'],MinimumOSVersion='17.0',UIDeviceFamily=[1,2],
    LSRequiresIPhoneOS=True,UIRequiresFullScreen=True,UIRequiredDeviceCapabilities=['arm64'],
    UILaunchScreen={},UIStatusBarStyle='UIStatusBarStyleLightContent',
    # Users configure arbitrary gateway names at runtime. Require exact HTTP consent
    # in main.m, reject redirects and keep browser networking restricted by CSP.
    NSAppTransportSecurity={'NSAllowsArbitraryLoads':True},
    NSLocalNetworkUsageDescription='连接你指定的局域网模型网关，发送任务并接收生成结果。',
    UIFileSharingEnabled=True,LSSupportsOpeningDocumentsInPlace=True,
    UISupportedInterfaceOrientations=['UIInterfaceOrientationPortrait','UIInterfaceOrientationLandscapeRight','UIInterfaceOrientationLandscapeLeft'],
    CFBundleIconFiles=icons,
    CFBundleIcons={'CFBundlePrimaryIcon':{'CFBundleIconFiles':icons[:2],'UIPrerenderedIcon':True}})
meta['CFBundleIcons~ipad']={'CFBundlePrimaryIcon':{'CFBundleIconFiles':icons,'UIPrerenderedIcon':True}}
(app/'Info.plist').write_bytes(plistlib.dumps(meta,fmt=plistlib.FMT_BINARY))
ipa=out/'PocketLab-0.3.0-unsigned.ipa'
with ZipFile(ipa,'w',compression=ZIP_DEFLATED) as zip:
    for f in sorted(app.iterdir()):
        if f.name!='PocketLab':f.chmod(0o644)
        zip.write(f,f.relative_to(out))
print(ipa,hashlib.sha256(ipa.read_bytes()).hexdigest())
