//! The board's advice on one ticket: what is going on in its thread, what the
//! person could do about it, and the words for each.
//!
//! ```text
//!   a row picked ──▶ the ticket and its comments ──▶ claude -p --model haiku ──▶ context · options · replies
//! ```
//!
//! The board itself is arithmetic — who asked, who answered, how long ago —
//! and that is enough to say a ticket is stuck. It is not enough to say what
//! to do about it, because that takes reading the thread: a follow-up worth
//! sending is about the question, not about the fact that there was one.
//! That reading is this module, and it is the only part of the board a model
//! does.
//!
//! The call is [`run_claude`](crate::memos::run_claude)'s, borrowed the way
//! notes borrow it: no tools, no connectors, text in and text out, and
//! hurried, because somebody is looking at the card it fills. Nothing here
//! posts anything. What comes back is a draft in a text box, and sending it
//! is a button the person presses with the words in front of them.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::memos::{run_claude, ChildSlot, ClaudeRun, Instructions, Prompt};

const ADVISE_TIMEOUT: Duration = Duration::from_secs(60);
const ADVISE_MODEL: &str = "haiku";

/// how much of a description or a comment is worth sending: the thread is the
/// point, and one pasted log should not crowd the rest of it out
const CLIP: usize = 1800;
/// the newest comments are where the ball is; a fifty-comment thread's first
/// forty are history
const LAST_COMMENTS: usize = 14;

pub(crate) const ADVISE_SYSTEM: &str = r#"You help one person keep many tickets moving. You are given one ticket: its title, state, pull request, description and comment thread. Comments marked (me) were written by that person — or by coding agents posting as them. Decide what the person should do on this ticket next and write it for them.

Answer with one JSON object and nothing else — no prose around it, no code fence:

{
  "context": "<at most two sentences and 40 words: what this ticket is stuck on right now and who has the ball. Plain words, names, no preamble, no history.>",
  "options": [
    { "label": "<2-4 words>", "why": "<one short sentence: when this is the right move>", "reply": "<the comment to post, ready to send — or an empty string if this option needs no comment>" }
  ],
  "suggested": <index of the option you would take>
}

Rules:
- Give two or three options that are really different moves: for example ask again, decide it yourself and say so, ask someone else, reply to the answer and proceed, close the question out. Not three wordings of one move.
- A reply is written as the person, first person, to the people in the thread. Short: one to three sentences. Specific to this thread — restate the actual question or decision in a few words rather than saying "following up". Mention people as @name exactly as their names appear in the thread, and only people who should act.
- If someone answered and the answer settles it, the suggested option is to acknowledge and say what happens next.
- If the person asked something and nobody replied, the suggested option is a follow-up that makes answering easy: offer the default you would go with and a date, so silence can count as yes.
- Never invent facts, reasons or decisions that are not in the ticket: a reply may give a deadline for answering, but it may not justify a choice with something the thread does not say. If the thread does not say enough to choose, say so in the context and make the suggested reply the question that would settle it.
- Plain language. No greetings, no sign-offs, no emoji, no apologies for following up."#;

fn clip(text: &str) -> String {
    let t = text.trim();
    if t.chars().count() <= CLIP {
        return t.to_string();
    }
    let cut: String = t.chars().take(CLIP).collect();
    format!("{cut}…")
}

/// The ticket as the model reads it. Plain text with headings rather than
/// JSON: it is a thread, and a thread reads better as one.
fn message(d: &crate::linear::IssueDetail) -> String {
    let i = &d.issue;
    let mut out = format!(
        "# {} — {}\n\nState: {}\nAssignee: {}\n",
        i.identifier,
        i.title,
        i.state,
        i.assignee.as_deref().unwrap_or("nobody"),
    );
    for p in &i.prs {
        out.push_str(&format!(
            "Pull request: #{} {}{}\n",
            p.number,
            p.status,
            if p.has_conflicts { " (has conflicts)" } else { "" }
        ));
    }
    if !i.labels.is_empty() {
        let names: Vec<&str> = i.labels.iter().map(|l| l.name.as_str()).collect();
        out.push_str(&format!("Labels: {}\n", names.join(", ")));
    }
    out.push_str(&format!("\n## Description\n\n{}\n\n## Comments, oldest first\n\n", clip(&d.description)));
    let mut comments: Vec<&crate::linear::Comment> = d.comments.iter().collect();
    comments.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    let skip = comments.len().saturating_sub(LAST_COMMENTS);
    if skip > 0 {
        out.push_str(&format!("({skip} earlier comments left out)\n\n"));
    }
    if comments.is_empty() {
        out.push_str("(none)\n");
    }
    for c in comments.into_iter().skip(skip) {
        out.push_str(&format!(
            "### {}{} · {}\n\n{}\n\n",
            c.author,
            if c.mine { " (me)" } else if !c.human { " (integration)" } else { "" },
            c.created_at.get(..10).unwrap_or(&c.created_at),
            clip(&c.body),
        ));
    }
    out
}

/// What to do about one ticket, as the JSON the model was asked for — handed
/// to the frontend as text, which reads it the way it reads every file an
/// agent wrote: anything it doesn't recognise is dropped.
#[tauri::command]
pub async fn board_advise(app: tauri::AppHandle, root: String, id: String) -> Result<String, String> {
    let detail = crate::linear::linear_issue(app.clone(), root, id).await?;
    let message = message(&detail);
    let cwd = crate::memos::neutral_dir(&app);

    tauri::async_runtime::spawn_blocking(move || {
        // its own slot, like a note's paste: answered while the person waits,
        // behind nothing and holding nothing up
        let slot: Arc<ChildSlot> = Arc::new(Mutex::new(None));
        run_claude(ClaudeRun {
            prompt: Prompt { instructions: Instructions::Advise, extra: None, message },
            cwd,
            slot: &slot,
            timeout: ADVISE_TIMEOUT,
            model: Some(ADVISE_MODEL),
            hurried: true,
            timed_out: "the suggestion gave up after a minute",
        })
        .text
    })
    .await
    .map_err(|e| format!("the suggestion never ran: {e}"))?
}
