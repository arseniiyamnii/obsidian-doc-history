import WebSocket from "ws";
import fs from "node:fs";

const port = process.env.CDP_PORT || "9233";
const vault = process.env.CDP_VAULT || "ObsidianTestVault";
const [cmd, arg] = process.argv.slice(2);

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = targets.find((t) => t.type === "page" && t.title.includes(` - ${vault} - `));
if (!target) {
	console.error(`no window for vault ${vault}`);
	process.exit(1);
}

const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
let id = 0;
const pending = new Map();
ws.on("message", (m) => {
	const msg = JSON.parse(m);
	if (msg.id && pending.has(msg.id)) {
		pending.get(msg.id)(msg);
		pending.delete(msg.id);
	}
});
const send = (method, params = {}) =>
	new Promise((r) => {
		const i = ++id;
		pending.set(i, r);
		ws.send(JSON.stringify({ id: i, method, params }));
	});

if (cmd === "eval") {
	const expr = arg === "-" ? fs.readFileSync(0, "utf8") : arg;
	const res = await send("Runtime.evaluate", {
		expression: `(async () => { ${expr} })()`,
		awaitPromise: true,
		returnByValue: true,
	});
	if (res.result?.exceptionDetails) {
		console.error(JSON.stringify(res.result.exceptionDetails.exception?.description ?? res.result.exceptionDetails, null, 2));
		process.exitCode = 1;
	} else {
		const v = res.result?.result?.value;
		console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
	}
} else if (cmd === "shot") {
	const res = await send("Page.captureScreenshot", { format: "png" });
	fs.writeFileSync(arg, Buffer.from(res.result.data, "base64"));
	console.log(arg);
} else {
	console.error("usage: cdp.mjs eval '<js body with return>' | eval - | shot <file.png>");
	process.exitCode = 2;
}
ws.close();
