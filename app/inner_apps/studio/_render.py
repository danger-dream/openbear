"""Optional isolated browser process. Receives only a page and mock fixtures via stdin."""
import json
import sys


def check():
    try:
        from playwright.sync_api import Error, sync_playwright
    except ImportError:
        return {'status': 'unavailable'}
    frame = sys.stdin.read()
    calls, errors, sizes = [], [], []
    interactions = 0
    with sync_playwright() as runtime:
        try:
            browser = runtime.chromium.launch(executable_path=sys.argv[1], timeout=5000, args=[
                '--no-sandbox', '--disable-background-networking', '--disable-extensions',
                '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-sync', '--disable-quic',
                '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--js-flags=--max-old-space-size=96'])
        except Error:
            return {'status': 'unavailable'}
        ctx = browser.new_context(offline=True, service_workers='block', accept_downloads=False)
        ctx.route('**/*', lambda route: route.abort())
        page = ctx.new_page()
        host = 'https://preview.invalid/'
        content = '<!doctype html><style>body{margin:0}iframe{border:0;width:100%;height:700px}</style>' + frame
        page.route(host, lambda route: route.fulfill(body=content, content_type='text/html; charset=utf-8'))
        page.set_default_timeout(1800)
        page.on('pageerror', lambda _: errors.append('script_error') if not errors else None)
        try:
            for width, theme in [(1024, 'light'), (390, 'dark'), (320, 'light')]:
                page.set_viewport_size({'width': width, 'height': 720})
                page.emulate_media(color_scheme=theme)
                page.goto(host)
                page.wait_for_timeout(80)
                child = page.frames[1]
                if child.url != 'about:srcdoc' or errors:
                    break
                if not child.evaluate('''() => !!(document.body?.offsetHeight &&
                       (document.body.innerText.trim() || Array.from(document.body.children).some(el=>el.offsetHeight)))'''):
                    errors.append('empty_page')
                    break
                controls = child.locator('button:visible:enabled, input[type=range]:visible:enabled, select:visible:enabled')
                if controls.count():
                    controls.first.evaluate('''el=>{
                       if(el.tagName==='BUTTON')return el.click();
                       if(el.tagName==='SELECT')el.selectedIndex=Math.max(0,el.length-1);else el.stepUp();
                       for(const type of ['input','change'])el.dispatchEvent(new Event(type,{bubbles:true}));
                    }''')
                    interactions += 1
                    page.wait_for_timeout(60)
                if child.evaluate('document.documentElement.scrollWidth > innerWidth + 1'):
                    errors.append('layout_overflow')
                calls.extend(child.evaluate('''() => window.__calls.slice(0,12).filter(x=>typeof x==='string' && x.length<=131072)'''))
                sizes.append({'width': width, 'theme': theme})
                if errors:
                    break
        finally:
            browser.close()
    if errors or len(sizes) != 3:
        return {'status': 'failed', 'code': errors[0] if errors else 'render_failed', 'sizes': sizes}
    return {'status': 'passed', 'sizes': sizes, 'interactions': interactions, 'mockCalls': len(calls), 'calls': calls}


if __name__ == '__main__':
    print(json.dumps(check(), ensure_ascii=False))
