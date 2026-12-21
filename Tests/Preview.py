import os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
prefix = Path('App/PageView.swift').read_text().split('let prefix = """')[1].split('"""')[0].strip()
sample = Path("App/Orbit.html").read_text()
with sync_playwright() as driver:
    browser = driver.webkit.launch(executable_path=os.getenv('WEBKIT_BIN'))
    page = browser.new_page(viewport={'width':390,'height':770},has_touch=True)
    errors=[]
    requests=[]
    page.on('pageerror', lambda e:errors.append(str(e)))
    page.on('request', lambda req:requests.append(req.url))
    page.route("**/*", lambda route:route.abort())
    page.add_script_tag(path="App/agent.js")
    result=page.evaluate("""html=>{
        const go=(action,p)=>JSON.parse(Pocket.step(action,JSON.stringify(p)))
        go("start",{source:"",prompt:"sample",id:"1",model:"fixture"})
        go("reply",{choices:[{message:{tool_calls:[{id:"1",function:{name:"write_html",arguments:JSON.stringify({html})}}]}}]})
        return go("reply",{choices:[{message:{content:"ok"}}]})
    }""",sample)
    assert result['html']==sample
    page.set_content(prefix+result['html'])
    expect(page.locator("output")).to_have_text("00")
    if os.getenv("SHOT"):
        page.screenshot(path=os.getenv("SHOT"))
    page.get_by_role("button").tap()
    expect(page.locator("output")).to_have_text("01")
    page.keyboard.press("ArrowUp")
    page.wait_for_timeout(320)
    assert page.evaluate("dir[1]") == -1
    page.get_by_role("button").tap()
    assert page.locator('button').inner_text()=='继续'
    assert not errors,errors
    page.set_content(prefix+'<img src="https://invalid.example/test"><script>fetch("https://invalid.example/get").catch(()=>{})</script>')
    page.wait_for_timeout(300)
    assert not requests,requests
    print("WebKit",browser.version,"passed: agent, preview, score, turn, pause, CSP")
    page = browser.new_page(viewport={'width':390,'height':820})
    page.goto(Path("PocketLab.html").resolve().as_uri())
    expect(page.locator("#log")).to_have_text("write_html ✓")
    frame=page.frame_locator("iframe")
    expect(frame.locator("output")).to_have_text("00")
    page.locator("#edit").click()
    expect(page.locator("#log")).to_have_text("apply_patch ✓")
    expect(frame.locator("button")).to_have_css("background-color","rgb(192, 171, 255)")
    assert "#c0abff" in page.locator("#source").text_content()
    if os.getenv('SHOT'):
        page.screenshot(path=os.getenv('SHOT'))
    page.locator("#edit").click()
    expect(frame.locator("button")).to_have_css("background-color","rgb(146, 239, 193)")
    print("Standalone patch demo passed")
    browser.close()
