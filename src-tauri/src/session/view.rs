use super::*;

impl SessionService {
    pub fn snapshot_for(&self, settings: &settings::Settings) -> Snapshot {
        self.project(settings, self.tunnel.status(), self.engine.snapshot())
    }
    fn project(
        &self,
        settings: &settings::Settings,
        tunnel: tunnel::Snapshot,
        mut core: core::Snapshot,
    ) -> Snapshot {
        let generated = settings.profile.mode == crate::profile::Mode::Generated;
        let mut actual = self.runtime.snapshot();
        if generated {
            let local_error = actual.error;
            actual = tunnel.runtime.clone();
            actual.error = tunnel.error.clone().or(actual.error).or(local_error);
            actual.status = tunnel.phase.runtime_status().into();
            actual.cleanup_pending = tunnel.phase == tunnel::Phase::CleanupRequired;
        }
        let r = &actual;
        if core.adoption_wait == Some(core::AdoptionWait::Cleanup) && r.pid.is_some() {
            core.adoption_wait = Some(core::AdoptionWait::Running);
        }
        let busy = self.gate.runtime_busy() || self.gate.closing() || !core.initialized;
        let editing = self.gate.connection_editing();
        let writable = !busy && !editing && !r.cleanup_pending && self.store.error().is_none();
        let restore = self.intent.lock().unwrap().restore;
        let applied_value = self.applied.lock().unwrap().clone();
        let applied = applied_value.as_ref().map(|a| &a.input);
        let request = self.target.lock().unwrap().clone();
        let catalog_node = applied.as_ref().and_then(|input| {
            settings
                .profile
                .nodes
                .iter()
                .find(|n| n.id == input.node.id && n.origin == input.node.origin)
        });
        let desired = applied.map(|input| self.current_connection(settings, input));
        let running = generated && tunnel.phase == tunnel::Phase::Running && r.pid.is_some();
        let reconnect_blocked_reason = if running {
            match &desired {
                Some(Ok(_)) => None,
                Some(Err(error)) => Some(error.clone()),
                None => Some("当前连接信息尚未确认，请稍后重试".into()),
            }
        } else {
            None
        };
        Snapshot {
            mode: settings.profile.mode,
            session_id: tunnel.session_id.clone(),
            target: request.as_ref().map(|r| r.node.clone()),
            connection_action: request.as_ref().map(|r| r.action),
            operation: tunnel.operation.clone(),
            activity: tunnel.activity_summary.clone(),
            can_select_node: generated && writable,
            can_connect: generated && writable && core.usable,
            can_start: !busy
                && !editing
                && r.pid.is_none()
                && !r.cleanup_pending
                && self.store.error().is_none()
                && core.usable
                && if generated {
                    settings.profile.selected_node.is_some()
                } else {
                    settings.config_path.is_some()
                },
            can_stop: !self.gate.closing()
                && !self.gate.stopping()
                && (self.tunnel.network_busy()
                    || r.pid.is_some()
                    || r.cleanup_pending
                    || r.status == "starting"
                    || self.gate.runtime_busy()
                    || matches!(restore, Restore::Waiting | Restore::Starting)),
            can_reconnect: running && writable && reconnect_blocked_reason.is_none(),
            can_edit_connection: generated && writable,
            reconnect_blocked_reason,
            can_import: !busy
                && !editing
                && r.pid.is_none()
                && !r.cleanup_pending
                && self.runtime.stopped().is_ok()
                && self.store.error().is_none(),
            core,
            restore,
            runtime: r.clone(),
            network: tunnel.network,
            running_node: if generated {
                tunnel.running_node.clone().map(|node| {
                    settings
                        .profile
                        .nodes
                        .iter()
                        .find(|n| n.id == node.id)
                        .map(|n| {
                            let mut actual = node.clone();
                            actual.name = n.name.clone();
                            actual.tags = n.tags.clone();
                            actual
                        })
                        .unwrap_or(node)
                })
            } else {
                None
            },
            running_node_state: match (applied.as_ref(), catalog_node) {
                (Some(_), None) => "removed",
                (Some(input), Some(node)) if input.node.spec != node.spec => "updated",
                (Some(_), Some(_)) => "current",
                _ => "none",
            }
            .into(),
            running_connection_options: if generated {
                tunnel.running_connection_options
            } else {
                None
            },
            running_bypass: generated && tunnel.running_bypass,
            pending_changes: running
                && matches!((&desired, applied), (Some(Ok(candidate)), Some(actual)) if candidate.fingerprint() != actual.fingerprint()),
            phase: if self.gate.stopping() {
                "stopping".into()
            } else if generated {
                tunnel.phase.as_str().into()
            } else {
                r.status.clone()
            },
            authorization_stage: if generated {
                tunnel.authorization_stage
            } else {
                None
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn core_adoption_wait_distinguishes_a_running_tunnel_from_cleanup_without_a_pid() {
        let root = std::env::temp_dir().join(format!(
            "ss-adoption-view-{}",
            crate::random::token().unwrap()
        ));
        let app = crate::app::Application::open(root.clone(), "0.0.0".into()).unwrap();
        let settings = app.store.snapshot();
        for (pid, expected) in [
            (Some(42), core::AdoptionWait::Running),
            (None, core::AdoptionWait::Cleanup),
        ] {
            let mut core = app.core.snapshot();
            core.adoption_wait = Some(core::AdoptionWait::Cleanup);
            let tunnel = tunnel::Snapshot {
                phase: if pid.is_some() {
                    tunnel::Phase::Running
                } else {
                    tunnel::Phase::CleanupRequired
                },
                runtime: runtime::RuntimeSnapshot {
                    pid,
                    ..Default::default()
                },
                ..Default::default()
            };
            assert_eq!(
                app.session
                    .project(&settings, tunnel, core)
                    .core
                    .adoption_wait,
                Some(expected)
            );
        }
        drop(app);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn reconnect_projects_latest_current_node_without_mutating_selection_or_files() {
        let root =
            std::env::temp_dir().join(format!("ss-view-{}", crate::random::token().unwrap()));
        let app = crate::app::Application::open(root.clone(), "0.0.0".into()).unwrap();
        let preview = app
            .profiles
            .preview("trojan://old@a.test:443#A\ntrojan://b@b.test:443#B")
            .unwrap();
        app.profiles
            .commit(preview.ticket, preview.nodes_revision)
            .unwrap();
        let mut settings = app.store.snapshot();
        let input = app
            .session
            .connection_for(
                &settings,
                settings.profile.nodes[0].clone(),
                "1.14.4".into(),
            )
            .unwrap();
        *app.session.applied.lock().unwrap() = Some(Applied {
            operation_id: 1,
            input: input.clone(),
        });
        settings.profile.selected_node = Some(settings.profile.nodes[1].id.clone());
        let tunnel = tunnel::Snapshot {
            phase: tunnel::Phase::Running,
            runtime: runtime::RuntimeSnapshot {
                pid: Some(42),
                ..Default::default()
            },
            running_node: Some(input.node.summary()),
            ..Default::default()
        };
        let project = |settings: &settings::Settings| {
            let mut core = app.session.engine.snapshot();
            core.initialized = true;
            core.usable = true;
            app.session.project(settings, tunnel.clone(), core)
        };
        let view = project(&settings);
        assert!(view.can_reconnect);
        assert!(!view.pending_changes);
        assert!(!root.join("rules").exists());
        settings.profile.nodes[0].spec =
            crate::profile::import::parse("trojan://new@new.test:443#A")
                .unwrap()
                .nodes
                .remove(0)
                .spec;
        let view = project(&settings);
        assert!(view.pending_changes);
        assert_eq!(view.running_node_state, "updated");
        let candidate = app.session.current_connection(&settings, &input).unwrap();
        assert!(candidate.node.spec == settings.profile.nodes[0].spec);
        assert_eq!(candidate.node.id, input.node.id);
        assert_ne!(
            settings.profile.selected_node.as_deref(),
            Some(candidate.node.id.as_str())
        );
        settings.profile.nodes[0].spec = input.node.spec.clone();
        assert!(!project(&settings).pending_changes);
        let edit = app.gate.begin(Kind::ConnectionEdit).unwrap();
        assert!(!project(&settings).can_reconnect);
        assert!(!project(&settings).can_connect);
        drop(edit);
        std::fs::create_dir_all(root.join("rules")).unwrap();
        std::fs::write(root.join("rules/index.json"), b"broken").unwrap();
        let view = project(&settings);
        assert!(!view.can_reconnect);
        assert!(!view.pending_changes);
        assert!(view.reconnect_blocked_reason.is_some());
        settings.profile.nodes.remove(0);
        let view = project(&settings);
        assert_eq!(view.running_node_state, "removed");
        assert!(!view.can_reconnect);
        drop(app);
        let _ = std::fs::remove_dir_all(root);
    }
}
