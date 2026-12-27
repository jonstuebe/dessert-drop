// Serves the game from static assets.
//
// This Worker runs only for "/" (see run_worker_first in wrangler.jsonc), which it answers with
// /index.html, since html_handling is "none" there. Everything else goes straight to the assets.

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname === "/") {
			return env.ASSETS.fetch(new Request(new URL("/index.html", url), request));
		}
		return env.ASSETS.fetch(request);
	},
};
