# ruff: noqa: F401,F403,F405
from __future__ import annotations

from app.web_console.auth_api import PWA_PUBLIC_FILES
from app.web_console.compression import compression_middleware
from app.web_console.core import *
from app.web_console.live_stream import *
from app.web_console.websockets import WebSockets


class WebAdminAppMixin:
    def _allowed_origins(self, request: web.Request) -> set[str]:
        origins: set[str] = set()
        if self.config.web.custom_url:
            custom = _origin_key(self.config.web.custom_url)
            if custom:
                origins.add(custom)
        host = request.headers.get("X-Forwarded-Host") or request.headers.get("Host") or ""
        proto = (request.headers.get("X-Forwarded-Proto") or request.scheme or "http").split(",", 1)[0].strip()
        if host:
            current = _origin_key(f"{proto}://{host}")
            if current:
                origins.add(current)
        return origins

    def _origin_allowed(self, request: web.Request) -> bool:
        origin = request.headers.get("Origin") or ""
        referer = request.headers.get("Referer") or ""
        if (request.headers.get("Upgrade") or "").lower() == "websocket":
            candidate = _origin_key(origin or referer)
            # Non-browser clients may omit Origin/Referer. Browser cross-site
            # WebSocket CSRF carries Origin; when present it must be same-origin.
            if not candidate:
                return True
            return candidate in self._allowed_origins(request)
        if request.method.upper() in {"GET", "HEAD", "OPTIONS"}:
            return True
        # 同源表单/旧客户端可能不带 Origin/Referer；保留兼容，带了就必须同源。
        candidate = _origin_key(origin or referer)
        if not candidate:
            return True
        return candidate in self._allowed_origins(request)

    def _request_is_https(self, request: web.Request) -> bool:
        # Keep the same reverse-proxy scheme convention used by origin checks.
        proto = (request.headers.get("X-Forwarded-Proto") or request.scheme or "http").split(",", 1)[0].strip().lower()
        return proto == "https" or request.secure

    def _https_login_url(self, request: web.Request) -> str:
        configured = _origin_key(self.config.web.custom_url)
        if configured.startswith("https://") and not self._request_is_https(request):
            # Only configuration can select the redirect host, never request headers.
            return configured + "/login"
        return ""

    def _cookie_secure(self, request: web.Request) -> bool:
        return self._request_is_https(request) or _origin_key(self.config.web.custom_url).startswith("https://")

    def make_app(self) -> web.Application:
        app = web.Application(middlewares=[compression_middleware, self._auth_middleware])
        from app.webhooks.http import install as install_webhooks
        install_webhooks(app, self)
        from app.web_console.notifications_api import install as install_notifications
        install_notifications(app, self)
        from app.cron.http import install as install_cron
        install_cron(app, self)
        from app.inner_apps.http import install as install_inner_apps
        install_inner_apps(app, self)
        from app.web_console.work_device import install as install_work_device
        install_work_device(app, self)
        from app.web_console.client_preferences import install as install_client_preferences
        install_client_preferences(app, self)
        if getattr(self, "managed_runtime", None) is not None:
            from app.managed.http import install as install_managed
            install_managed(app, self, self.managed_runtime)
        if getattr(self, "instances", None) is not None:
            from app.instances.http import install as install_instances
            install_instances(app, self, self.instances)
        if getattr(self, "servers", None) is not None:
            from app.servers.http import install as install_servers
            install_servers(app, self, self.servers)
            from app.ddns.http import install as install_ddns
            install_ddns(app, self, self.servers)
        app.cleanup_ctx.append(self._realtime_context)
        app.cleanup_ctx.append(self._web_push_context)
        sockets = WebSockets()
        app.on_response_prepare.append(sockets.prepare)
        app.on_shutdown.append(sockets.stop_accepting)
        app.on_shutdown.append(self._realtime_shutdown)
        app.on_shutdown.append(sockets.close)
        app.add_routes([
            web.get("/health", self.handle_health),
            web.get("/", self.handle_index),
            web.get("/login", self.handle_index),
            web.get("/chat", self.handle_index),
            web.get("/memory", self.handle_index),
            web.get("/secrets", self.handle_index),
            web.get("/docs", self.handle_index),
            web.get("/notes", self.handle_index),
            web.get("/mcp", self.handle_index),
            web.get("/settings", self.handle_index),
            web.get("/statistics", self.handle_index),
            web.get("/webhooks", self.handle_index),
            web.get("/cron", self.handle_index),
            web.get("/instances", self.handle_index),
            web.get("/servers", self.handle_index),
            web.get("/ddns", self.handle_index),
            web.get("/assets/{path:.*}", self.handle_asset),
            *(web.get(path, self.handle_pwa_asset) for path in PWA_PUBLIC_FILES),
            web.get("/api/auth/mode", self.handle_api_auth_mode),
            web.post("/api/auth/password/login", self.handle_api_password_login),
            web.post("/api/auth/password/change", self.handle_api_password_change),
            web.post("/api/auth/login/start", self.handle_login_post),
            web.get("/api/auth/login/status/{request_uuid}", self.handle_api_auth_status),
            web.post("/api/auth/login/consume/{request_uuid}", self.handle_api_auth_consume),
            web.get("/api/auth/session", self.handle_api_auth_session),
            web.get("/api/push/key", self.handle_api_push_key),
            web.post("/api/push/status", self.handle_api_push_status),
            web.post("/api/push/presence", self.handle_api_push_presence),
            web.post("/api/push/subscription", self.handle_api_push_subscribe),
            web.delete("/api/push/subscription", self.handle_api_push_unsubscribe),
            web.post("/api/push/test", self.handle_api_push_test),
            web.get("/api/auth/sessions", self.handle_api_auth_sessions),
            web.delete("/api/auth/sessions/{session_id:\\d+}", self.handle_api_auth_session_revoke),
            web.get("/api/conversations", self.handle_api_conversations),
            web.post("/api/conversations", self.handle_api_conversation_create),
            web.get("/api/conversation-tree/bootstrap", self.handle_api_conversation_tree_bootstrap),
            web.get("/api/conversation-tree/children", self.handle_api_conversation_tree_children),
            web.get("/api/conversation-tree/search", self.handle_api_conversation_tree_search),
            web.get("/api/conversation-tree/status", self.handle_api_conversation_tree_status),
            web.post("/api/conversation-tree/read", self.handle_api_conversation_activity_read),
            web.get("/api/assistant/conversations", self.handle_api_assistant_conversations),
            web.get("/api/conversation-tree/folders", self.handle_api_conversation_tree_folders),
            web.get("/api/conversation-tree/locate-folder/{folder_uuid}", self.handle_api_conversation_tree_folder_locate),
            web.get("/api/conversation-tree/locate/{conversation_uuid}", self.handle_api_conversation_tree_locate),
            web.post("/api/conversation-tree/move/impact", self.handle_api_conversation_tree_move_impact),
            web.post("/api/conversation-tree/move", self.handle_api_conversation_tree_move),
            web.post("/api/conversation-retention/preview", self.handle_api_conversation_retention_preview),
            web.post("/api/conversation-folders", self.handle_api_conversation_folder_create),
            web.patch("/api/conversation-folders/{folder_uuid}", self.handle_api_conversation_folder_patch),
            web.get("/api/conversation-folders/{folder_uuid}/properties", self.handle_api_conversation_folder_properties),
            web.post("/api/conversation-folders/{folder_uuid}/properties/impact", self.handle_api_conversation_folder_properties_impact),
            web.put("/api/conversation-folders/{folder_uuid}/properties", self.handle_api_conversation_folder_properties_update),
            web.get("/api/conversation-folders/{folder_uuid}/extensions", self.handle_api_folder_extensions),
            web.put("/api/conversation-folders/{folder_uuid}/extensions", self.handle_api_folder_extensions_update),
            web.post("/api/conversation-folders/{folder_uuid}/delete", self.handle_api_conversation_folder_delete),
            web.post("/api/conversations/batch", self.handle_api_conversation_batch),
            web.post("/api/conversations/resources/cleanup-preview", self.handle_api_cleanup_preview),
            web.get("/api/conversations/defaults", self.handle_api_conversation_defaults),
            web.patch("/api/conversations/defaults", self.handle_api_conversation_defaults_patch),
            web.get("/api/conversations/{conversation_uuid}/properties", self.handle_api_conversation_properties),
            web.put("/api/conversations/{conversation_uuid}/properties", self.handle_api_conversation_properties_put),
            web.post("/api/conversations/{conversation_uuid}/properties/impact", self.handle_api_conversation_properties_impact),
            web.get("/api/conversations/{conversation_uuid}/collab", self.handle_api_conversation_collab),
            web.get("/api/collab/requests/{request_uuid}", self.handle_api_collab_request),
            web.post("/api/collab/requests/{request_uuid}/cancel", self.handle_api_collab_request_cancel),
            web.get("/api/collab/groups/{group_uuid}", self.handle_api_collab_group),
            web.put("/api/collab/groups/{group_uuid}", self.handle_api_collab_group_update),
            web.post("/api/collab/members/{conversation_uuid}/restore", self.handle_api_collab_member_restore),
            web.get("/api/prompt-tools", self.handle_api_prompt_tools),
            web.post("/api/prompt-template/preview", self.handle_api_prompt_template_preview),
            web.get("/api/conversations/{conversation_uuid}/message-visibility", self.handle_api_message_visibility),
            web.put("/api/conversations/{conversation_uuid}/message-visibility", self.handle_api_message_visibility_update),
            web.get("/api/conversations/{conversation_uuid}/hidden-messages/{operation_id}", self.handle_api_hidden_message_preview),
            web.get("/api/conversations/{conversation_uuid}/state", self.handle_api_conversation_state),
            web.get("/api/conversations/{conversation_uuid}/operations", self.handle_api_conversation_operations),
            web.get("/api/conversations/{conversation_uuid}/operations/{operation_id}/detail", self.handle_api_conversation_operation_detail),
            web.get("/api/conversations/{conversation_uuid}/operations/{operation_id}/file", self.handle_api_conversation_tool_file),
            web.get("/api/conversations/{conversation_uuid}/operations/{operation_id}/file/content", self.handle_api_conversation_tool_file_content),
            web.get("/api/conversations/{conversation_uuid}/search", self.handle_api_conversation_search),
            web.get("/api/conversations/{conversation_uuid}/operations/{operation_id}/window", self.handle_api_conversation_operation_window),
            web.get("/api/conversations/{conversation_uuid}/compactions/{summary_id:\\d+}", self.handle_api_conversation_compaction),
            web.get("/api/conversations/{conversation_uuid}/frames", self.handle_api_conversation_frames),
            web.get("/api/conversations/{conversation_uuid}/resources", self.handle_api_conversation_resources),
            web.get("/api/conversations/{conversation_uuid}/resources/{resource_id}", self.handle_api_resource_file),
            web.get("/api/conversations/{conversation_uuid}/resources/{resource_id}/content", self.handle_api_resource_file),
            web.get("/api/conversations/{conversation_uuid}/resources/{resource_id}/thumbnail", self.handle_api_resource_file),
            web.get("/api/conversations/{conversation_uuid}/resources/{resource_id}/diff", self.handle_api_resource_diff),
            web.get("/api/conversations/{conversation_uuid}/artifacts", self.handle_api_conversation_artifacts),
            web.get("/api/conversations/{conversation_uuid}/artifacts/{artifact_uuid}", self.handle_api_conversation_artifact),
            web.get("/api/conversations/{conversation_uuid}/artifacts/{artifact_uuid}/content", self.handle_api_conversation_artifact_content),
            web.post("/api/conversations/{conversation_uuid}/uploads", self.handle_api_upload_create),
            web.put("/api/conversations/{conversation_uuid}/uploads/{upload_uuid}", self.handle_api_upload_chunk),
            web.post("/api/conversations/{conversation_uuid}/uploads/{upload_uuid}/complete", self.handle_api_upload_complete),
            web.delete("/api/conversations/{conversation_uuid}/uploads/{upload_uuid}", self.handle_api_upload_delete),
            web.get("/api/conversations/{conversation_uuid}/ws", self.handle_api_conversation_ws),
            web.get("/api/events/ws", self.handle_api_global_ws),
            web.get("/api/reference-catalog", self.handle_api_reference_catalog),
            web.post("/api/references/preview", self.handle_api_reference_preview),
            web.post("/api/references/inspect", self.handle_api_reference_inspect),
            web.get("/api/references/servers", self.handle_api_reference_servers),
            web.get("/api/reference-history/{conversation_uuid}", self.handle_api_reference_history),
            web.get("/api/conversations/{conversation_uuid}/context-editor", self.handle_api_context_editor),
            web.put("/api/conversations/{conversation_uuid}/context-editor", self.handle_api_context_editor_save),
            web.post("/api/conversations/{conversation_uuid}/context-editor/preview", self.handle_api_context_editor_preview),
            web.put("/api/conversations/{conversation_uuid}/context-editor/draft", self.handle_api_context_editor_draft),
            web.post("/api/conversations/{conversation_uuid}/context-editor/branch", self.handle_api_context_editor_branch),
            web.post("/api/conversations/{conversation_uuid}/compact", self.handle_api_conversation_compact),
            web.post("/api/conversations/{conversation_uuid}/system-prompt/preview", self.handle_api_conversation_prompt_preview),
            web.put("/api/conversations/{conversation_uuid}/system-prompt", self.handle_api_conversation_prompt_update),
            web.post("/api/conversations/{conversation_uuid}/stop", self.handle_api_conversation_stop),
            web.get("/api/conversations/{conversation_uuid}/extensions", self.handle_api_conversation_extensions),
            web.put("/api/conversations/{conversation_uuid}/extensions", self.handle_api_conversation_extensions_update),
            web.delete("/api/conversations/{conversation_uuid}/prompt-suggestions", self.handle_api_conversation_prompt_suggestions_dismiss),
            web.post("/api/conversations/{conversation_uuid}/retry/cancel", self.handle_api_conversation_retry_cancel),
            web.post("/api/conversations/{conversation_uuid}/retry/now", self.handle_api_conversation_retry_now),
            web.post("/api/conversations/{conversation_uuid}/confirmations/{confirmation_id}/answer", self.handle_api_conversation_confirmation_answer),
            web.post("/api/conversations/{conversation_uuid}/title/generate", self.handle_api_conversation_title_generate),
            web.patch("/api/conversations/{conversation_uuid}", self.handle_api_conversation_patch),
            web.get("/api/conversations/{conversation_uuid}/task-memories", self.handle_api_task_memories),
            web.get("/api/conversations/{conversation_uuid}/task-memories/tasks", self.handle_api_task_memory_tasks),
            web.get("/api/conversations/{conversation_uuid}/task-memories/preview", self.handle_api_task_memory_preview),
            web.get("/api/conversations/{conversation_uuid}/task-memories/{memory_uuid}", self.handle_api_task_memory_detail),
            web.post("/api/conversations/{conversation_uuid}/task-memories", self.handle_api_task_memory_create),
            web.patch("/api/conversations/{conversation_uuid}/task-memories/{memory_uuid}", self.handle_api_task_memory_update),
            web.delete("/api/conversations/{conversation_uuid}/task-memories/{memory_uuid}", self.handle_api_task_memory_delete),
            web.post("/api/conversations/{conversation_uuid}/task-memories/{memory_uuid}/restore", self.handle_api_task_memory_restore),
            web.get("/api/conversations/{conversation_uuid}/work-items", self.handle_api_work_items),
            web.get("/api/conversations/{conversation_uuid}/work-items/{number}", self.handle_api_work_item_detail),
            web.patch("/api/conversations/{conversation_uuid}/work-items/{number}", self.handle_api_work_item_update),
            web.delete("/api/conversations/{conversation_uuid}/work-items/{number}", self.handle_api_work_item_delete),
            web.post("/api/conversations/{conversation_uuid}/work-items/{number}/children", self.handle_api_work_item_add),
            web.post("/api/conversations/{conversation_uuid}/work-items/{number}/drop", self.handle_api_work_item_drop),
            web.post("/api/conversations/{conversation_uuid}/work-items/{number}/reopen", self.handle_api_work_item_reopen),
            web.get("/api/conversations/{conversation_uuid}/work-items/{number}/file", self.handle_api_work_item_file),
            web.get("/api/conversations/{conversation_uuid}/work-items/{number}/file/content", self.handle_api_work_item_file_content),
            web.get("/api/conversations/{conversation_uuid}/work-items/{number}/file/diff", self.handle_api_work_item_file_diff),
            web.get("/api/notes", self.handle_api_notes),
            web.post("/api/notes", self.handle_api_note_create),
            web.patch("/api/notes/{note_uuid}", self.handle_api_note_update),
            web.post("/api/notes/{note_uuid}/copy-global", self.handle_api_note_copy_global),
            web.delete("/api/notes/{note_uuid}", self.handle_api_note_delete),
            web.post("/api/notes/sheets", self.handle_api_note_sheet_create),
            web.patch("/api/notes/sheets/{sheet_uuid}", self.handle_api_note_sheet_update),
            web.delete("/api/notes/sheets/{sheet_uuid}", self.handle_api_note_sheet_delete),
            web.get("/api/kb-notes/tree", self.handle_api_kb_notes_tree),
            web.get("/api/kb-notes/search", self.handle_api_kb_notes_search),
            web.post("/api/kb-notes/items", self.handle_api_kb_note_create),
            web.post("/api/kb-notes/capture", self.handle_api_kb_note_capture),
            web.get("/api/kb-notes/items/{note_uuid}", self.handle_api_kb_note_detail),
            web.patch("/api/kb-notes/items/{note_uuid}", self.handle_api_kb_note_update),
            web.post("/api/kb-notes/items/{note_uuid}/append", self.handle_api_kb_note_append),
            web.post("/api/kb-notes/items/{note_uuid}/move", self.handle_api_kb_note_move),
            web.delete("/api/kb-notes/items/{note_uuid}", self.handle_api_kb_note_delete),
            web.get("/api/kb-notes/items/{note_uuid}/export", self.handle_api_kb_note_export),
            web.post("/api/kb-notes/assets", self.handle_api_kb_note_asset_upload),
            web.get("/api/kb-notes/assets/{asset_uuid}", self.handle_api_kb_note_asset_get),
            web.get("/api/kb-notes/assets/{asset_uuid}/{filename:.*}", self.handle_api_kb_note_asset_get),
            web.post("/api/kb-notes/import/files", self.handle_api_kb_notes_files_import),
            web.post("/api/conversations/{conversation_uuid}/duplicate", self.handle_api_conversation_duplicate),
            web.post("/api/conversations/{conversation_uuid}/reorder", self.handle_api_conversation_reorder),
            web.post("/api/conversations/{conversation_uuid}/pin", self.handle_api_conversation_pin),
            web.post("/api/conversations/{conversation_uuid}/unpin", self.handle_api_conversation_unpin),
            web.post("/api/conversations/{conversation_uuid}/model", self.handle_api_conversation_model),
            web.post("/api/conversations/{conversation_uuid}/thinking", self.handle_api_conversation_thinking),
            web.post("/api/conversations/{conversation_uuid}/fast", self.handle_api_conversation_fast),
            web.post("/api/conversations/{conversation_uuid}/agent-run-config", self.handle_api_conversation_agent_run_config),
            web.post("/api/conversations/{conversation_uuid}/context-strategy", self.handle_api_conversation_context_strategy),
            web.post("/api/conversations/{conversation_uuid}/image-one-turn", self.handle_api_conversation_image_one_turn),
            web.post("/api/conversations/{conversation_uuid}/prompt-template", self.handle_api_conversation_prompt_template),
            web.get("/api/conversations/{conversation_uuid}/turns/{turn_uuid}/suffix", self.handle_api_conversation_turn_suffix_preview),
            web.delete("/api/conversations/{conversation_uuid}/turns/{turn_uuid}/suffix", self.handle_api_conversation_turn_suffix_delete),
            web.delete("/api/conversations/{conversation_uuid}", self.handle_api_conversation_delete),
            web.get("/api/audit-logs", self.handle_api_audit),
            web.get("/api/statistics", self.handle_api_statistics),
            web.get("/api/audit-logs/export.json", self.handle_api_audit_export),
            web.get("/api/audit-logs/{audit_id:\\d+}", self.handle_api_audit_detail),
            web.get("/api/mcp/status", self.handle_api_mcp_status),
            web.patch("/api/mcp/enabled", self.handle_api_mcp_enabled),
            web.patch("/api/mcp/servers/{server}/enabled", self.handle_api_mcp_server_enabled),
            web.patch("/api/mcp/servers/{server}/approval", self.handle_api_mcp_server_approval),
            web.patch("/api/mcp/servers/{server}/agent-access", self.handle_api_mcp_server_agent_access),
            web.get("/api/mcp/servers/{server}/tools", self.handle_api_mcp_server_discover_tools),
            web.patch("/api/mcp/servers/{server}/tools", self.handle_api_mcp_server_tools),
            web.post("/api/mcp/servers/{server}/confirm-exposure", self.handle_api_mcp_server_confirm_exposure),
            web.post("/api/mcp/servers/{server}/refresh-tools", self.handle_api_mcp_server_refresh_tools),
            web.post("/api/mcp/servers/{server}/uninstall", self.handle_api_mcp_server_uninstall),
            web.post("/api/mcp/reload", self.handle_api_mcp_reload),
            web.post("/api/system/restart", self.handle_api_system_restart),
            web.get("/api/system/version", self.handle_api_system_version),
            web.post("/api/system/update", self.handle_api_system_update),
            web.post("/api/system/update/ack", self.handle_api_system_update_ack),
            web.get("/api/settings/specs", self.handle_api_settings_specs),
            web.get("/api/settings", self.handle_api_settings_get),
            web.post("/api/settings/prompt-preview", self.handle_api_settings_prompt_preview),
            web.post("/api/settings/web-task-notifications/test", self.handle_api_web_task_notification_test),
            web.post("/api/settings/browser/test", self.handle_api_browser_connection_test),
            web.patch("/api/settings/{path:.+}", self.handle_api_settings_patch),
            web.get("/api/models-dev/status", self.handle_api_models_dev_status),
            web.post("/api/models-dev/refresh", self.handle_api_models_dev_refresh),
            web.get("/api/models-dev/providers", self.handle_api_models_dev_providers),
            web.get("/api/models-dev/provider-models", self.handle_api_models_dev_provider_models),
            web.get("/api/models-dev/search", self.handle_api_models_dev_search),
            web.post("/api/models-dev/match", self.handle_api_models_dev_match),
            web.get("/api/channels", self.handle_api_channels),
            web.post("/api/channels", self.handle_api_channel_create),
            web.post("/api/channels/reorder", self.handle_api_channels_reorder),
            web.post("/api/channels/primary", self.handle_api_channels_primary),
            web.post("/api/channels/compression", self.handle_api_channels_compression),
            web.post("/api/channels/models/fetch", self.handle_api_channels_fetch_models),
            web.get("/api/channels/{name}", self.handle_api_channel_detail),
            web.patch("/api/channels/{name}", self.handle_api_channel_update),
            web.delete("/api/channels/{name}", self.handle_api_channel_delete),
            web.post("/api/channels/{name}/test", self.handle_api_channel_test),
            web.get("/api/channels/{name}/test/{job_uuid}", self.handle_api_channel_test_status),
            web.post("/api/channels/{name}/models", self.handle_api_channel_model_create),
            web.post("/api/channels/{name}/models/reorder", self.handle_api_channel_models_reorder),
            web.get("/api/channels/{name}/models-dev/matches", self.handle_api_channel_models_dev_matches),
            web.post("/api/channels/{name}/models-dev/preview", self.handle_api_channel_models_dev_batch_preview),
            web.post("/api/channels/{name}/models-dev/sync", self.handle_api_channel_models_dev_batch_sync),
            web.post("/api/channels/{name}/models/{model_id}/test", self.handle_api_channel_model_test),
            web.post("/api/channels/{name}/models/{model_id}/models-dev/preview", self.handle_api_channel_model_models_dev_preview),
            web.post("/api/channels/{name}/models/{model_id}/models-dev/sync", self.handle_api_channel_model_models_dev_sync),
            web.patch("/api/channels/{name}/models/{model_id}", self.handle_api_channel_model_update),
            web.delete("/api/channels/{name}/models/{model_id}", self.handle_api_channel_model_delete),
            web.post("/api/auth/logout", self.handle_api_logout),
            web.get("/api/memory/categories", self.handle_api_memory_categories),
            web.get("/api/memory/entries", self.handle_api_memory_entries),
            web.get("/api/memory/entries/{item_id}", self.handle_api_memory_entry_detail),
            web.post("/api/memory/entries", self.handle_api_memory_entry_create),
            web.put("/api/memory/entries/{item_id}", self.handle_api_memory_entry_update),
            web.delete("/api/memory/entries/{item_id}", self.handle_api_memory_entry_delete),
            web.get("/api/memory/secrets", self.handle_api_memory_secrets),
            web.get("/api/memory/secrets/{item_id}", self.handle_api_memory_secret_detail),
            web.post("/api/memory/secrets", self.handle_api_memory_secret_create),
            web.put("/api/memory/secrets/{item_id}", self.handle_api_memory_secret_update),
            web.delete("/api/memory/secrets/{item_id}", self.handle_api_memory_secret_delete),
            web.get("/api/memory/docs", self.handle_api_memory_docs),
            web.get("/api/memory/docs/{item_id}", self.handle_api_memory_doc_detail),
            web.post("/api/memory/docs", self.handle_api_memory_doc_create),
            web.put("/api/memory/docs/{item_id}", self.handle_api_memory_doc_update),
            web.delete("/api/memory/docs/{item_id}", self.handle_api_memory_doc_delete),
            web.get("/api/memory/templates", self.handle_api_memory_templates),
            web.post("/api/memory/templates", self.handle_api_memory_template_create),
            web.post("/api/memory/templates/import-builtin", self.handle_api_memory_template_import_builtin),
            web.get("/api/memory/templates/personas", self.handle_api_memory_personas),
            web.post("/api/memory/templates/sync-personas", self.handle_api_memory_personas_sync),
            web.put("/api/memory/templates/{item_id}", self.handle_api_memory_template_update),
            web.delete("/api/memory/templates/{item_id}", self.handle_api_memory_template_delete),
            web.get("/api/prompt-templates/choices", self.handle_api_prompt_template_choices),
            web.post("/api/memory/reorder", self.handle_api_memory_reorder),
            web.post("/api/memory/preview", self.handle_api_memory_preview),
            web.get("/api/memory/render-logs", self.handle_api_memory_render_logs),
            web.get("/api/memory/render-logs/{log_id:\\d+}", self.handle_api_memory_render_log_detail),
            web.get("/api/conversations/{conversation_uuid}/agents/{task_uuid}/instance", self.handle_api_rath_task_instance),
            web.get("/api/conversations/{conversation_uuid}/agents/{task_uuid}/plan", self.handle_api_rath_task_plan),
            web.get("/api/conversations/{conversation_uuid}/agents/{task_uuid}/events", self.handle_api_rath_task_events),
            web.get("/api/rath/options", self.handle_api_rath_options),
            web.get("/api/rath/agents", self.handle_api_rath_agents),
            web.post("/api/rath/agents", self.handle_api_rath_agent_create),
            web.put("/api/rath/agents/{agent_id:\\d+}", self.handle_api_rath_agent_update),
            web.post("/api/rath/agents/{agent_id:\\d+}/trial", self.handle_api_rath_agent_trial),
            web.delete("/api/rath/agents/{agent_id:\\d+}", self.handle_api_rath_agent_delete),
        ])
        return app

    async def _json_body(self, request: web.Request) -> dict[str, Any]:
        try:
            data = await request.json()
        except Exception:
            return {}
        return data if isinstance(data, dict) else {}

__all__ = [name for name in globals() if not name.startswith("__")]
