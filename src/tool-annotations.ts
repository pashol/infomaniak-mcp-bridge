import type {Tool} from "@modelcontextprotocol/sdk/types.js";

const read = {readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true};
const create = {readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false};
const setState = {...create, idempotentHint: true};
const destructive = {...create, destructiveHint: true};
const send = {...destructive, openWorldHint: true};

// Only reviewed tools get defaults. Unknown tools pass through unchanged.
const defaults = new Map<string, NonNullable<Tool["annotations"]>>([
    ["mail_list_mailboxes", read],
    ["mail_list_folders", read],
    ["mail_list_emails", read],
    ["mail_search_emails", read],
    ["mail_download_attachment", read],
    ["mail_list_drafts", read],
    ["mail_read_email", read], // Verified with mail 2.2.0: fetching an unread message preserved its unseen state.
    ["mail_create_folder", create],
    ["mail_rename_folder", setState],
    ["mail_delete_folder", destructive],
    ["mail_create_draft", create],
    ["mail_update_draft", destructive],
    ["mail_delete_draft", destructive],
    ["mail_send_email", send],
    ["mail_send_draft", send],
    ["mail_mark_email", setState],
    ["mail_flag_email", setState],
    ["mail_move_email", setState],
    ["mail_archive_email", setState],
    ["mail_delete_email", destructive],
    ["calendar_list_calendars", read],
    ["calendar_list_events", read],
    ["calendar_get_event", read],
    // All three can notify external attendees, depending on the arguments.
    ["calendar_create_event", send],
    ["calendar_update_event", send],
    ["calendar_delete_event", send],
]);

export function withToolAnnotations(service: string, tool: Tool): Tool {
    if (!tool.name.startsWith(`${service}_`)) return tool;
    const hints = defaults.get(tool.name);
    if (!hints) return tool;
    // A change in upstream write behaviour needs review before filling other hints.
    const upstream = tool.annotations;
    if (upstream?.readOnlyHint !== undefined && upstream.readOnlyHint !== hints.readOnlyHint) return tool;
    return {...tool, annotations: {...hints, ...upstream}};
}
