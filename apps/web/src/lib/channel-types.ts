import type { Channel } from "./api";

/** Every kind of alert channel, with the name people know it by. */
export const CHANNEL_TYPES: { id: Channel["type"]; label: string; desc: string }[] = [
  { id: "discord", label: "Discord", desc: "Send alerts through a Discord channel webhook." },
  { id: "teams", label: "Microsoft Teams", desc: "Send alerts to a Teams Workflow webhook set to “Anyone” authentication; messages are capped at 4000 characters." },
  { id: "ntfy", label: "ntfy", desc: "Publish alerts to an ntfy topic." },
  { id: "bark", label: "Bark", desc: "Push alerts to an iPhone with the Bark app." },
  { id: "apprise", label: "Apprise", desc: "Forward alerts to your own Apprise API server, which reaches 100+ services." },
  { id: "slack", label: "Slack", desc: "Post to a channel with an incoming webhook." },
  { id: "lark", label: "Lark / Feishu", desc: "Post to a group with a custom bot." },
  { id: "email", label: "Email", desc: "Send alerts to an address or on-call alias." },
  { id: "telegram", label: "Telegram", desc: "Message a chat or group through your bot." },
  { id: "pagerduty", label: "PagerDuty", desc: "Trigger and resolve incidents on a service." },
  { id: "webhook", label: "Webhook", desc: "Send a signed request to any URL, with the standard JSON payload or your own template." },
  { id: "push", label: "Mobile app (push)", desc: "Notify the OpenUptime app on your team's phones." },
  { id: "browser", label: "Browser notifications", desc: "Notify the browsers your team has turned notifications on in." },
];

export const channelTypeLabel = (type: string): string => CHANNEL_TYPES.find((x) => x.id === type)?.label ?? type;
