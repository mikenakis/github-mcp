/**
 * [Claude] The landing page at the root of the server, and its logo, which is also the favicon.
 */

const logo = `<svg width="256" height="256" viewBox="0 0 256 256" version="1.1" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#14110f" /><stop offset="1" stop-color="#090909" /></linearGradient><linearGradient x1="12.003693" y1="93.10775" x2="12.003693" y2="395.85068" gradientTransform="scale(1.3908819,0.71896832)" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#3a2a20" /><stop offset="1" stop-color="#241a14" /></linearGradient><g id="ray"><rect x="-7" y="-92" width="14" height="70" rx="7" /></g><g fill="#d97757"><use xlink:href="#ray" /><use xlink:href="#ray" transform="matrix(0.8660254,0.5,-0.425,0.73612159,0,0)" /><use xlink:href="#ray" transform="rotate(60)" /><use xlink:href="#ray" transform="matrix(0,1,-0.8,0,0,0)" /><use xlink:href="#ray" transform="rotate(120)" /><use xlink:href="#ray" transform="matrix(-0.8660254,0.5,-0.45,-0.77942286,0,0)" /><use xlink:href="#ray" transform="scale(-1)" /><use xlink:href="#ray" transform="matrix(-0.8660254,-0.5,0.4,-0.69282032,0,0)" /><use xlink:href="#ray" transform="rotate(-120)" /><use xlink:href="#ray" transform="matrix(0,-1,0.9,0,0,0)" /><use xlink:href="#ray" transform="rotate(-60)" /><use xlink:href="#ray" transform="matrix(0.8660254,-0.5,0.425,0.73612159,0,0)" /><circle r="26" cx="0" cy="0" /></g></defs><g transform="matrix(15.051752,0,0,15.051752,7.5859866,7.5859866)" style="font-family:'Noto Sans';text-anchor:middle"><rect x="0.5" y="0.5" width="15" height="15" rx="0.98976934" fill="#0067c0" ry="0.98976934" /><g fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round"><path d="m 5.5,5.8 v 4.4 m 5,-4.4 c 0,3 -5,2.4 -5,4.4" /><circle cx="5.5" cy="4.1999998" r="1.6" /><circle cx="5.5" cy="11.8" r="1.6" /><circle cx="10.5" cy="4.1999998" r="1.6" /></g></g></svg>`;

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
