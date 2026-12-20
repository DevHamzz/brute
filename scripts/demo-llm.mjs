// A tiny scripted "model" used only to drive BRUTE for README screenshots.
// It speaks the OpenAI chat-completions protocol, so the real agent loop, tools and UI run unchanged.
// Usage: node scripts/demo-llm.mjs <port>
import http from "node:http";

const port = Number(process.argv[2] || 8799);

function reply(res, message) {
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      id: "demo",
      object: "chat.completion",
      created: 0,
      model: "demo",
      choices: [{ index: 0, finish_reason: "stop", message }],
    }),
  );
}

const call = (id, name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { messages } = JSON.parse(body);
      const lastUserIdx = messages.map((m) => m.role).lastIndexOf("user");
      const user = String(messages[lastUserIdx]?.content ?? "").toLowerCase();
      const toolMsgs = messages.slice(lastUserIdx + 1).filter((m) => m.role === "tool");

      if (user.includes("src folder")) {
        if (toolMsgs.length === 0) return reply(res, call("d1", "list_dir", { path: "src" }));
        if (toolMsgs.length === 1) return reply(res, call("d2", "get_datetime", {}));
        const files = toolMsgs[0].content
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        const when = toolMsgs[1].content.split(" (")[0];
        return reply(res, {
          role: "assistant",
          content: `src/ has ${files.length} entries: ${files.join(", ")}.\nIt is ${when}.`,
        });
      }

      if (user.includes("tidy my downloads")) {
        if (toolMsgs.length === 0)
          return reply(
            res,
            call("p1", "propose_plan", {
              title: "Tidy the Downloads folder",
              steps: ["List what is in Downloads", "Create folders: Docs, Images, Installers", "Move each file into its folder (undoable with /undo)"],
              tools: ["list_dir", "move_path"],
            }),
          );
        return reply(res, { role: "assistant", content: "Plan noted. (demo model stops here)" });
      }

      if (user.includes("mum")) {
        if (toolMsgs.length === 0)
          return reply(res, call("w1", "whatsapp_send", { to: "Mum", text: "On my way! Be there in 20 minutes." }));
        return reply(res, {
          role: "assistant",
          content: "Okay, I did not send it. Want me to change the message, or send it to someone else?",
        });
      }

      return reply(res, { role: "assistant", content: "Demo model: nothing scripted for that." });
    });
  })
  .listen(port, "127.0.0.1", () => console.log(`demo llm on ${port}`));
