use objc2::{msg_send, runtime::AnyObject, MainThreadMarker};
use objc2_foundation::NSRect;

// Read-only evidence for the isolated smoke path, in logical AppKit coordinates.
pub fn traffic_lights(window: &tauri::WebviewWindow) -> Result<serde_json::Value, String> {
    let _main = MainThreadMarker::new().ok_or("窗口测量必须在主线程执行")?;
    let native = window.ns_window().map_err(|e| e.to_string())?;
    if native.is_null() {
        return Err("原生主窗口缺失".into());
    }
    unsafe {
        let native = &*native.cast::<AnyObject>();
        let content: *mut AnyObject = msg_send![native, contentView];
        if content.is_null() {
            return Err("原生主窗口内容缺失".into());
        }
        let content_bounds: NSRect = msg_send![content, bounds];
        let flipped: bool = msg_send![content, isFlipped];
        let mut controls = Vec::new();
        let mut aligned = true;
        for index in 0..3usize {
            let button: *mut AnyObject = msg_send![native, standardWindowButton: index];
            if button.is_null() {
                return Err("原生窗口按钮缺失".into());
            }
            let bounds: NSRect = msg_send![button, bounds];
            let rect: NSRect = msg_send![button, convertRect: bounds, toView: content];
            let center = rect.origin.y + rect.size.height / 2.0;
            let center_y = if flipped {
                center
            } else {
                content_bounds.size.height - center
            };
            aligned &= (center_y - 24.0).abs() <= 1.0
                && rect.origin.x >= 0.0
                && rect.origin.x + rect.size.width <= 82.0;
            controls.push(serde_json::json!({
                "index": index, "x": rect.origin.x, "centerY": center_y,
                "width": rect.size.width, "height": rect.size.height,
            }));
        }
        let metrics = serde_json::json!({ "controls": controls });
        if aligned {
            Ok(metrics)
        } else {
            Err(format!(
                "原生窗口按钮未对齐 48px 主行或超出预留区域：{metrics}"
            ))
        }
    }
}
