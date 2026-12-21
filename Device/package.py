from pathlib import Path
from subprocess import run
from zipfile import ZipFile, ZIP_DEFLATED
from shutil import copyfile, rmtree, which
import plistlib,os,hashlib,struct,sys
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
    copyfile('../legacy/Engine/upstream/'+name,app/name)
icons={'Pocket60@2x.png':120,'Pocket60@3x.png':180,'Pocket76@2x.png':152,'Pocket83.5@2x.png':167}
if which('rsvg-convert') and which('convert'):
    for name,width in icons.items():
        run(['rsvg-convert','-w',str(width),'-h',str(width),'icon.svg','-o',out/'icon.png'],check=True)
        run(['convert',out/'icon.png','-alpha','off','-strip','PNG24:'+str(app/name)],check=True)
elif sys.platform=='darwin':
    run(['swift','-module-cache-path',out/'ModuleCache','icons.swift',
         *(f'{width}={app/name}' for name,width in icons.items())],check=True)
else:
    raise SystemExit('Install rsvg-convert and ImageMagick convert to render icons.')

def verify_icon(data,width):
    if (not data.startswith(b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR') or
        data[16:26]!=struct.pack('>IIBB',width,width,8,2)):
        raise ValueError(f'Expected {width}x{width} PNG24')
    offset=8
    pixels=0
    while offset+12<=len(data):
        length,kind=struct.unpack_from('>I4s',data,offset)
        offset+=12+length
        if kind==b'tRNS':raise ValueError('Transparent icon')
        if kind==b'IDAT':pixels+=length
        if kind==b'IEND' and offset==len(data) and pixels:return
    raise ValueError('Incomplete PNG')

version='0.4.0'
meta=dict(CFBundleName='PocketLab',CFBundleDisplayName='PocketLab',CFBundleExecutable='PocketLab',
    CFBundleVersion='8',CFBundleShortVersionString=version,CFBundleIdentifier='io.pocketlab.demo.local',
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
    CFBundleIconFiles=list(icons),
    CFBundleIcons={'CFBundlePrimaryIcon':{'CFBundleIconFiles':list(icons)[:2],'UIPrerenderedIcon':True}})
meta['CFBundleIcons~ipad']={'CFBundlePrimaryIcon':{'CFBundleIconFiles':list(icons),'UIPrerenderedIcon':True}}
(app/'Info.plist').write_bytes(plistlib.dumps(meta,fmt=plistlib.FMT_BINARY))
ipa=out/f'PocketLab-{version}-unsigned.ipa'
with ZipFile(ipa,'w',compression=ZIP_DEFLATED) as zip:
    for f in sorted(app.iterdir()):
        if f.name!='PocketLab':f.chmod(0o644)
        zip.write(f,f.relative_to(out))
with ZipFile(ipa) as archive:
    root='Payload/PocketLab.app/'
    if archive.testzip() is not None:raise ValueError('Invalid IPA')
    for name,width in icons.items():
        verify_icon(archive.read(root+name),width)
        print(name,width,'x',width,'RGB')
    exe=archive.read(root+'PocketLab')
    if exe[:8]!=bytes.fromhex('cffaedfe0c000001') or struct.unpack_from('<I',exe,12)[0]!=2:
        raise ValueError('Expected arm64 Mach-O executable')
    offset=32
    ios=False
    for _ in range(struct.unpack_from('<I',exe,16)[0]):
        cmd,size=struct.unpack_from('<II',exe,offset)
        if cmd==0x1d:raise ValueError('Unexpected code signature')
        if cmd==0x32:ios=struct.unpack_from('<I',exe,offset+8)[0]==2
        offset+=size
    if not ios:raise ValueError('Expected iOS LC_BUILD_VERSION')
print('ZIP OK, unsigned iOS arm64',exe[:8].hex())
print(ipa,ipa.stat().st_size,'bytes',hashlib.sha256(ipa.read_bytes()).hexdigest())
