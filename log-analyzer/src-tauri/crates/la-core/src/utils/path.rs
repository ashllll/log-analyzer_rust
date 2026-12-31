//! 路径处理工具函数
//!
//! 提供跨平台的路径操作工具，包括路径规范化、安全拼接等功能。

/// 规范化路径分隔符
///
/// Windows 上将 `/` 替换为 `\`，其他平台保持原样。
pub fn normalize_path_separator(path: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        path.replace('/', "\\")
    }
    #[cfg(not(target_os = "windows"))]
    {
        path.to_string()
    }
}

/// 规范化虚拟路径分隔符
///
/// 在所有平台上统一将 `\` 转换为 `/`，确保导入、监听、索引和查询
/// 在 Windows/Linux/macOS 上始终引用相同的逻辑虚拟路径身份。
pub fn normalize_virtual_path(path: &str) -> String {
    path.replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_virtual_path_uses_forward_slashes_on_all_platforms() {
        assert_eq!(
            normalize_virtual_path(r"source\sub\app.log"),
            "source/sub/app.log"
        );
        assert_eq!(
            normalize_virtual_path(r"root/nested\child.log"),
            "root/nested/child.log"
        );
        assert_eq!(normalize_virtual_path("app.log"), "app.log");
    }
}
