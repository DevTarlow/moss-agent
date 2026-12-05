---
name: dashboard
description: How to add and read tasks on the person's own dashboard.
---

# The dashboard

Tasks live on the person's dashboard, which is a program they run, not a file in
the working folder. Two tools reach it, and only when this bot has been granted
the `dashboard` connector:

- `mcp_dashboard_add_task` adds one task. Its `text` is a single line starting
  with a verb — "feed the chickens", not "chickens need feeding at 6am".
- `mcp_dashboard_list_tasks` reads them, open ones first.

Do not try to find the dashboard's file and edit it. Do not guess a task's id:
the add tool answers with the list's size, not with the new id, so read the list
if you need to name one.

If either tool is missing from this turn, say the dashboard is not connected
rather than writing a task somewhere else.
