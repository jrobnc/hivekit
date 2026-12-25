// A local stand-in for the Messages API: records every request body and answers from `turns` (tool calls), then "done".
import http from "node:http";

export async function messagesStub(turns = []) {
  const bodies = [];
  const api = { bodies, turns, reply: "done" };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (!/\/v1\/messages(\?|$)/.test(req.url)) { res.writeHead(404).end("{}"); return; }
      bodies.push(raw);
      const body = JSON.parse(raw);
      // Side requests (titles and the like) carry no Write tool and must not use up a scripted turn.
      const main = (body.tools ?? []).some((t) => t.name === "Write");
      const turn = main ? turns.shift() : undefined;
      const block = turn
        ? { type: "tool_use", id: `toolu_${bodies.length}`, name: turn.name, input: turn.input }
        : { type: "text", text: api.reply };
      const stop = turn ? "tool_use" : "end_turn";
      const usage = { input_tokens: 1, output_tokens: 1 };
      const message = { id: `msg_${bodies.length}`, type: "message", role: "assistant", model: body.model, usage };
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...message, content: [block], stop_reason: stop, stop_sequence: null }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      send({ type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null } });
      send({ type: "content_block_start", index: 0, content_block: turn ? { ...block, input: {} } : { type: "text", text: "" } });
      send({
        type: "content_block_delta", index: 0,
        delta: turn ? { type: "input_json_delta", partial_json: JSON.stringify(turn.input) } : { type: "text_delta", text: api.reply },
      });
      send({ type: "content_block_stop", index: 0 });
      send({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage });
      send({ type: "message_stop" });
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return Object.assign(api, { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } });
}
