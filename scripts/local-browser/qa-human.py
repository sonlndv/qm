import asyncio
import os
import shutil
import sys
from urllib.parse import urlsplit
from playwright.async_api import async_playwright


async def main():
    url = sys.argv[1]
    origin = urlsplit(url)
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path=shutil.which('chromium'), chromium_sandbox=True)
        page = await browser.new_page(viewport={'width': 1280, 'height': 800})
        await page.context.add_cookies([{'name': 'portal_session', 'value': os.environ['QA_COOKIE'], 'url': f'{origin.scheme}://{origin.netloc}'}])
        await page.goto(url)
        await page.locator('html.noVNC_connected canvas').wait_for(timeout=15000)
        print('connected', flush=True)
        await asyncio.to_thread(input)
        canvas = page.locator('canvas')
        box = await canvas.bounding_box()
        await canvas.click(position={'x': box['width']*.5, 'y': box['height']*.40})
        await page.keyboard.type('Human reply')
        await canvas.click(position={'x': box['width']*.5, 'y': box['height']*.76})
        await page.wait_for_timeout(200)
        await browser.close()


asyncio.run(main())
