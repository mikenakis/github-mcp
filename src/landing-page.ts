/**
 * [Claude] The landing page at the root of the server, and its logo, which is also the favicon, as SVG and as ICO.
 */

const logo = `<svg width="256" height="256" viewBox="0 0 256 256" version="1.1" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#14110f" /><stop offset="1" stop-color="#090909" /></linearGradient><linearGradient x1="12.003693" y1="93.10775" x2="12.003693" y2="395.85068" gradientTransform="scale(1.3908819,0.71896832)" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#3a2a20" /><stop offset="1" stop-color="#241a14" /></linearGradient><g id="ray"><rect x="-7" y="-92" width="14" height="70" rx="7" /></g><g fill="#d97757"><use xlink:href="#ray" /><use xlink:href="#ray" transform="matrix(0.8660254,0.5,-0.425,0.73612159,0,0)" /><use xlink:href="#ray" transform="rotate(60)" /><use xlink:href="#ray" transform="matrix(0,1,-0.8,0,0,0)" /><use xlink:href="#ray" transform="rotate(120)" /><use xlink:href="#ray" transform="matrix(-0.8660254,0.5,-0.45,-0.77942286,0,0)" /><use xlink:href="#ray" transform="scale(-1)" /><use xlink:href="#ray" transform="matrix(-0.8660254,-0.5,0.4,-0.69282032,0,0)" /><use xlink:href="#ray" transform="rotate(-120)" /><use xlink:href="#ray" transform="matrix(0,-1,0.9,0,0,0)" /><use xlink:href="#ray" transform="rotate(-60)" /><use xlink:href="#ray" transform="matrix(0.8660254,-0.5,0.425,0.73612159,0,0)" /><circle r="26" cx="0" cy="0" /></g></defs><g transform="matrix(15.051752,0,0,15.051752,7.5859866,7.5859866)" style="font-family:'Noto Sans';text-anchor:middle"><rect x="0.5" y="0.5" width="15" height="15" rx="0.98976934" fill="#0067c0" ry="0.98976934" /><g fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round"><path d="m 5.5,5.8 v 4.4 m 5,-4.4 c 0,3 -5,2.4 -5,4.4" /><circle cx="5.5" cy="4.1999998" r="1.6" /><circle cx="5.5" cy="11.8" r="1.6" /><circle cx="10.5" cy="4.1999998" r="1.6" /></g></g></svg>`;

/**
 * [Claude] The logo as a Windows icon of 16, 32 and 48 pixels, in Base64, for clients that look only for
 * `/favicon.ico`.
 */
const faviconIcoBase64 =
	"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";

const name = "GitHub MCP";
const postTitle = "Voice-controlled version control (GitHub MCP)";
const postUrl = "https://blog.michael.gr/post/2026-12-13-github-mcp/";

export function landingPage(): Response {
	const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>${name}</title>
	<link rel="icon" type="image/svg+xml" href="/favicon.svg">
	<style>
		:root { color-scheme: light dark; }
		body { font-family: system-ui, sans-serif; min-height: 100vh; margin: 0; display: grid; place-items: center; }
		main { display: grid; grid-template-columns: auto auto; grid-template-rows: auto auto; column-gap: 1.25rem; align-items: center; padding: 1rem; }
		main > svg { grid-row: span 2; width: 6rem; height: 6rem; }
		h1 { margin: 0; font-size: 2rem; align-self: end; }
		p { margin: 0; font-size: 1.1rem; align-self: start; }
	</style>
</head>
<body>
<main>
	${logo}
	<h1>${name}</h1>
	<p>See <a href="${postUrl}">${postTitle}</a></p>
</main>
</body>
</html>
`;
	return new Response( html, { headers: { "Content-Type": "text/html; charset=utf-8" } } );
}

export function favicon(): Response {
	return new Response( logo, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } } );
}

export function faviconIco(): Response {
	const bytes = Uint8Array.from( atob( faviconIcoBase64 ), character => character.charCodeAt( 0 ) );
	return new Response( bytes, { headers: { "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=86400" } } );
}

/**
 * [Claude] Returns the icons of the server for the `serverInfo` of the MCP handshake, at `origin`, where the Worker
 * serves them.
 */
export function serverIcons( origin: string ): { src: string; mimeType: string; sizes: string[] }[] {
	return [
		{ src: `${origin}/favicon.svg`, mimeType: "image/svg+xml", sizes: [ "any" ] },
		{ src: `${origin}/favicon.ico`, mimeType: "image/x-icon", sizes: [ "16x16", "32x32", "48x48" ] }
	];
}
