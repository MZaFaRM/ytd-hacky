import express from "express";
import youtubeDl from "youtube-dl-exec";
import path from "path";
import fs from "fs";

const app = express();
app.use(express.urlencoded({ extended: true }));

// ---- state (single active job) ----
let downloading = false;
let currentProgress = 0;
let childProcess = null;
let fileOutput = "";
let logs = [];

// single SSE client (replace old on reconnect)
let sseClient =
	/** @type {null | { res: import('express').Response, tick: NodeJS.Timeout, hb: NodeJS.Timeout }} */ (
		null
	);

const downloadsDir = "downloads";
if (!fs.existsSync(downloadsDir))
	fs.mkdirSync(downloadsDir, { recursive: true });

app.get("/", (req, res) => {
	res.send(/*html*/ `
    <div>
      <h1>Audio Downloader</h1>
      <form method="POST" action="/submit">
        <input name="url" placeholder="YouTube URL" style="width:300px;" />
        <button type="submit" id="download-button">Convert</button>
      </form>

      <div id="progress-container" style="display:none;">
        <p id="progress-text">Progress: <span id="percent">Starting</span></p>
        <pre id="log-box" style="border:1px solid #ccc; padding:5px; max-height:300px; overflow:auto;"></pre>
        <p>
          <a href="#" id="link-container" style="display:none;">Download</a>
        </p>
      </div>

      <script>
        document.getElementById("progress-container").style.display = "block";
        const evt = new EventSource("/progress");
        evt.onmessage = (e) => {
          const { progress, track, logs } = JSON.parse(e.data);
          document.getElementById("percent").textContent =
            Number(progress) >= 100 ? "Done" : logs.length > 0 ? "Downloading..." : "Waiting...";
          document.getElementById("log-box").textContent = logs.join("\\n");
          if (Number(progress) >= 100) {
            const link = document.getElementById("link-container");
            link.href = "/download";
            link.style.display = "block";
            evt.close();
          }
        };
        evt.onerror = () => evt.close();
      </script>
    </div>
  `);
});

app.get("/status", (req, res) => {
	res.json({ active: downloading, track: fileOutput });
});

app.get("/progress", (req, res) => {
	// Replace previous client if any
	if (sseClient) {
		try {
			sseClient.res.end();
		} catch {}
		clearInterval(sseClient.tick);
		clearInterval(sseClient.hb);
		sseClient = null;
	}

	res.setHeader("Content-Type", "text/event-stream");
	res.setHeader("Cache-Control", "no-cache");
	res.setHeader("Connection", "keep-alive");
	res.flushHeaders();

	const send = () => {
		res.write(
			`data: ${JSON.stringify({
				progress: currentProgress,
				track: fileOutput,
				logs,
			})}\n\n`
		);
		if (Number(currentProgress) >= 100) {
			clearInterval(tick);
			clearInterval(hb);
			res.end();
			sseClient = null;
		}
	};

	// progress poll
	const tick = setInterval(send, 1000);
	// heartbeat (keep proxies from closing)
	const hb = setInterval(() => res.write(`:\n\n`), 15000);

	sseClient = { res, tick, hb };
	// send immediately
	send();

	req.on("close", () => {
		if (sseClient && sseClient.res === res) {
			clearInterval(tick);
			clearInterval(hb);
			sseClient = null;
		}
	});
});

app.post("/submit", async (req, res) => {
	try {
		reset();

		const url =
			req.body.url || "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
		downloading = true;

		childProcess = youtubeDl.exec(url, {
			embedThumbnail: true,
			addMetadata: true,
			verbose: true,
			extractAudio: true,
			convertThumbnails: "jpg",
			audioFormat: "mp3",
			audioQuality: 0,
			newline: true,
			output: `${downloadsDir}/%(title)s.%(ext)s`,
		});

		const handleLine = (line) => {
			const s = line.toString().trim();
			logs.push(s);
			if (logs.length > 200) logs.shift();

			const m =
				s.match(/\[download\]\s+(\d+(?:\.\d+)?)%/) ||
				s.match(/\s(\d+(?:\.\d+)?)%\s+of/i);
			if (m) {
				const pct = Math.max(0, Math.min(100, Number(m[1])));
				if (!Number.isNaN(pct)) currentProgress = pct;
			}
		};

		childProcess.stdout.on("data", handleLine);
		childProcess.stderr.on("data", handleLine);
		childProcess.catch((err) => {
			logs.push(`Error: ${err.message}`);
			finish(false);
		});

		childProcess.on("error", (err) => {
			logs.push(`Error: ${err.message}`);
			finish(false);
		});

		childProcess.on("close", () => {
			try {
				const track =
					fs
						.readdirSync(downloadsDir)
						.find((f) => f.endsWith(".mp3")) || "Untitled.mp3";
				fileOutput = path.join(downloadsDir, track);
				logs.push(`Saved: ${fileOutput}`);
				finish(true);
			} catch (err) {
				logs.push(`Error: ${err.message}`);
				fileOutput = "";
				finish(false);
			}
		});
	} catch (error) {
		logs.push(`Error in /submit: ${error.message}`);
		finish(false);
	}

	res.redirect("/");
});

app.get("/download", (req, res) => {
	if (!fileOutput || !fs.existsSync(fileOutput)) {
		return res.status(404).send(`No file available ${fileOutput}`);
	}
	res.download(path.resolve(fileOutput), path.basename(fileOutput), (err) => {
		if (!err) clearFile(fileOutput);
	});
});

app.post("/cancel", (req, res) => {
	if (childProcess) {
		try {
			childProcess.kill("SIGTERM");
			logs.push("Cancelled by user");
			finish(false);
		} catch {}
	}
	res.json({ ok: true });
});

// ---- helpers ----
function finish(ok) {
	downloading = false;
	currentProgress = 100;
	if (!ok) fileOutput = "";
}

function reset() {
	// stop previous job
	if (childProcess) {
		try {
			childProcess.kill("SIGTERM");
		} catch {}
	}
	childProcess = null;

	// fresh dir
	fs.rmSync(downloadsDir, { recursive: true, force: true });
	fs.mkdirSync(downloadsDir, { recursive: true });

	currentProgress = 0;
	fileOutput = "";
	logs = [];
}

function clearFile(filePath) {
	try {
		if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
	} catch (e) {
		console.error(`Failed to delete ${filePath}:`, e);
	}
}

const PORT = process.env.PORT || 3000;

app.listen(PORT, () =>
	console.log(`Server running on http://localhost:${PORT}`)
);
