use std::io::{self, BufRead, Write};

use serde_json::{json, Value};

use crate::cast::write_line;
use crate::{Api, Result};

const MAX_MESSAGE: usize = 1024 * 1024;

pub fn run(api: &Api) -> Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    bridge(&mut input, &mut output, |payload| api.mcp(payload))
}

fn bridge(
    input: &mut impl BufRead,
    output: &mut impl Write,
    mut send: impl FnMut(&[u8]) -> Result<Vec<u8>>,
) -> Result<()> {
    let mut line = Vec::new();
    while let Some(oversized) = read_line(input, &mut line)? {
        let reply = if oversized {
            Some(rpc_error(Value::Null, -32700, "Message exceeds 1 MiB"))
        } else if line.iter().all(u8::is_ascii_whitespace) {
            None
        } else {
            forward(&line, &mut send)
        };
        if let Some(reply) = reply {
            write_line(output, &reply)?;
            output.flush()?;
        }
    }
    Ok(())
}

fn read_line(input: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<Option<bool>> {
    line.clear();
    let mut oversized = false;
    loop {
        let buffer = input.fill_buf()?;
        if buffer.is_empty() {
            return Ok((oversized || !line.is_empty()).then_some(oversized));
        }
        let end = buffer.iter().position(|byte| *byte == b'\n');
        let data = &buffer[..end.unwrap_or(buffer.len())];
        if !oversized {
            oversized = line.len() + data.len() > MAX_MESSAGE;
            if !oversized {
                line.extend_from_slice(data);
            }
        }
        let consumed = if end.is_some() {
            data.len() + 1
        } else {
            data.len()
        };
        input.consume(consumed);
        if end.is_some() {
            return Ok(Some(oversized));
        }
    }
}

fn forward(line: &[u8], send: &mut impl FnMut(&[u8]) -> Result<Vec<u8>>) -> Option<Value> {
    let Ok(message) = serde_json::from_slice::<Value>(line) else {
        return Some(rpc_error(Value::Null, -32700, "Invalid JSON"));
    };
    let id = message
        .get("id")
        .filter(|id| id.is_string() || id.is_number());
    let request = message["method"]
        .as_str()
        .is_some_and(|method| !method.is_empty());
    let client_response = !request
        && id.is_some()
        && (message.get("result").is_some() ^ message.get("error").is_some());
    if message["jsonrpc"].as_str() != Some("2.0")
        || (!request && !client_response)
        || (message.get("id").is_some() && id.is_none())
        || (request && (message.get("result").is_some() || message.get("error").is_some()))
    {
        return Some(rpc_error(Value::Null, -32600, "Invalid JSON-RPC message"));
    }

    let response = send(line);
    if client_response {
        return None;
    }
    // A notification has no ID and receives no stdio response, even on HTTP errors.
    let id = id?;
    let reply = response
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(|reply| {
            reply["jsonrpc"].as_str() == Some("2.0")
                && reply.get("id") == Some(id)
                && (reply.get("result").is_some() ^ reply.get("error").is_some())
        });
    Some(reply.unwrap_or_else(|| {
        rpc_error(
            id.clone(),
            -32001,
            "AutoDocs returned no matching JSON response",
        )
    }))
}

fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_requests_and_suppresses_notification_replies() {
        let mut input = &b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}\n"[..];
        let mut output = Vec::new();
        let mut sent = Vec::new();
        bridge(&mut input, &mut output, |payload| {
            sent.push(payload.to_vec());
            Ok(if sent.len() == 1 {
                Vec::new()
            } else {
                br#"{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}"#.to_vec()
            })
        })
        .unwrap();
        assert_eq!(sent.len(), 2);
        let reply: Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(reply["id"], 1);
    }

    #[test]
    fn malformed_and_oversized_messages_do_not_reach_the_service() {
        let mut input = vec![b'x'; MAX_MESSAGE + 1];
        input.extend_from_slice(b"\n[{}]\n");
        let mut source = input.as_slice();
        let mut output = Vec::new();
        bridge(&mut source, &mut output, |_| {
            panic!("invalid input reached the service")
        })
        .unwrap();
        assert_eq!(output.iter().filter(|byte| **byte == b'\n').count(), 2);
    }
}
