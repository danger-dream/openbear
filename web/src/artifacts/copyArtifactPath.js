import {ElMessage} from "element-plus";
import {copyTextToClipboard} from "../utils/clipboard.js";
import {artifactSharedPath} from "./artifactFiles.js";

export async function copyArtifactPath(metadata) {
	const path = artifactSharedPath(metadata);
	if (!path) return;
	try { await copyTextToClipboard(path); ElMessage.success("工作区路径已复制"); }
	catch { ElMessage.error("复制失败，请手动选择路径"); }
}
