import { LL2_CONNECTED_VIDEO_MODELS, type LL2ConnectedVideoModel } from "@/lib/ll2-models";
import { ll2UpscaleTargetsFor } from "@/lib/ll2-upscale";
import { ll2FetchHdBlob, ll2RunHd, ll2WaitHdTask } from "@/services/ll2/ll2-hd";
import type { LL2MediaContent } from "@/services/ll2/ll2-media";
import { ll2GenerateVideo, ll2ResumeVideo } from "@/services/ll2/ll2-video";
import { uploadMediaFile } from "@/services/file-storage";
import { imageToDataUrl } from "@/services/image-storage";
import { captureVideoPoster } from "@/lib/video-poster";
import { useLL2Store } from "@/stores/use-ll2-store";
import type { AiConfig } from "@/stores/use-config-store";
import type { CanvasVideoEditOperation } from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

/**
 * 画布视频节点的 LL2 直连执行：复用首页一句话成片的同一条客户端链路。
 * 生成 →（可选）超分 → 本地/远端落盘，返回可直接写进节点 metadata 的内容。
 */
/** 画布配置里的模型带渠道前缀（ll2-primary::MiniMax-H3），生成时要用最后一段。 */
export function ll2BaseVideoModel(model: string): string {
    return (
        String(model || "")
            .split("::")
            .pop() || ""
    );
}

export function isLL2CanvasVideoModel(config: AiConfig): boolean {
    // 只按模型判断，不把「Key 是否已连接」混进路由：
    // 否则刷新后 Key 还没就绪时，LL2 模型会被当成普通模型走后端，报一个和 LL2 无关的 502。
    return (LL2_CONNECTED_VIDEO_MODELS as readonly string[]).includes(ll2BaseVideoModel(config.model));
}

export type LL2CanvasVideoResult = {
    content: string;
    storageKey?: string;
    /** 首帧海报 dataURL，给画布节点当预览图，避免只显示相机占位。 */
    posterUrl?: string;
    seconds: number;
    resolution: string;
    requiresAuth?: boolean;
    durationMs?: number;
    width?: number;
    height?: number;
    bytes?: number;
    mimeType?: string;
};

export type LL2CanvasResolvedImage = {
    id?: string;
    url: string;
    width?: number;
    height?: number;
};

export type LL2CanvasVideoSubmission = {
    prompt: string;
    media: LL2MediaContent[];
    mode: "text" | "frames" | "reference";
    modeLabel: string;
    imageCount: number;
    videoCount: number;
    audioCount: number;
};

const CANVAS_IMAGE_MENTION_RE = /@(?:图片|绘图|参考图)([1-9]\d*)(?![0-9])/g;
const CANVAS_VIDEO_MENTION_RE = /@视频([1-9]\d*)(?![0-9])/g;
const CANVAS_AUDIO_MENTION_RE = /@音频([1-9]\d*)(?![0-9])/g;
// 兼容用户在画布输入框手打的「图1 / 图片1 / 参考图1」，避开「地图1 / 构图1 / 截图1」等合成词。
const PLAIN_IMAGE_REF_RE = /(?<![<@A-Za-z0-9_])(?:参考图|图片)([1-9]\d*)(?![0-9])/g;
const PLAIN_SHORT_IMAGE_REF_RE = /(?<![地构截草蓝视原拼配插贴抠修生出美星版意企试宏鸿画制绘缩镜果面示<@A-Za-z0-9_])图([1-9]\d*)(?![0-9])/g;
const H3_PICTURE_TAG_RE = /<Picture\s+([1-9]\d*)>/gi;

function hasExplicitImageReferenceInPrompt(prompt: string, imageCount: number): boolean {
    if (imageCount <= 0) return false;
    const text = String(prompt || "");
    const patterns = [CANVAS_IMAGE_MENTION_RE, PLAIN_IMAGE_REF_RE, PLAIN_SHORT_IMAGE_REF_RE, H3_PICTURE_TAG_RE];
    for (const pattern of patterns) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(text))) {
            const index = Number(match[1]);
            if (index >= 1 && index <= imageCount) return true;
        }
    }
    return false;
}

function aspectRatiosDifferBeyond2Percent(first?: LL2CanvasResolvedImage, second?: LL2CanvasResolvedImage): boolean {
    if (!first?.width || !first?.height || !second?.width || !second?.height) return false;
    const r1 = first.width / first.height;
    const r2 = second.width / second.height;
    if (!Number.isFinite(r1) || !Number.isFinite(r2) || r1 <= 0 || r2 <= 0) return false;
    return Math.abs(r1 - r2) / Math.max(r1, r2) > 0.02;
}

/**
 * 把画布槽位引用（@图片1 / @绘图1 / @视频1 / @音频1 或手打的 图1/图片1）编译为 MiniMax-H3 多参考协议标签。
 * H3 官方多参考只认 <Picture N> / <Video N> / <Audio N>，不认 @图片N 或中文「图N」。
 */
export function compileH3MultiReferencePrompt(prompt: string, counts: { images: number; videos: number; audios: number }): string {
    let text = String(prompt || "").trim();
    if (!text) return text;
    if (counts.images > 0) {
        text = text.replace(CANVAS_IMAGE_MENTION_RE, (token, rawIndex: string) => {
            const index = Number(rawIndex);
            return index >= 1 && index <= counts.images ? `<Picture ${index}>` : token;
        });
        text = text.replace(PLAIN_IMAGE_REF_RE, (token, rawIndex: string) => {
            const index = Number(rawIndex);
            return index >= 1 && index <= counts.images ? `<Picture ${index}>` : token;
        });
        text = text.replace(PLAIN_SHORT_IMAGE_REF_RE, (token, rawIndex: string) => {
            const index = Number(rawIndex);
            return index >= 1 && index <= counts.images ? `<Picture ${index}>` : token;
        });
    }
    if (counts.videos > 0) {
        text = text.replace(CANVAS_VIDEO_MENTION_RE, (token, rawIndex: string) => {
            const index = Number(rawIndex);
            return index >= 1 && index <= counts.videos ? `<Video ${index}>` : token;
        });
    }
    if (counts.audios > 0) {
        text = text.replace(CANVAS_AUDIO_MENTION_RE, (token, rawIndex: string) => {
            const index = Number(rawIndex);
            return index >= 1 && index <= counts.audios ? `<Audio ${index}>` : token;
        });
    }

    // 规范化 <Picture N> 大小写，统计已显式绑定的图片编号；漏掉的参考图补齐指针，避免 H3 只跑单张图。
    const referencedImages = new Set<number>();
    text = text.replace(H3_PICTURE_TAG_RE, (_token, rawIndex: string) => {
        const index = Number(rawIndex);
        if (index >= 1 && index <= counts.images) referencedImages.add(index);
        return `<Picture ${index}>`;
    });

    if (counts.images >= 2 || (counts.images >= 1 && (counts.videos > 0 || counts.audios > 0))) {
        const missing: string[] = [];
        for (let i = 1; i <= counts.images; i += 1) {
            if (!referencedImages.has(i)) missing.push(`<Picture ${i}>`);
        }
        if (missing.length === counts.images) {
            text = `结合 ${missing.join("、")} 生成：${text}`;
        } else if (missing.length > 0) {
            text = `${text}，同时参考 ${missing.join("、")}`;
        }
    }
    return text.trim();
}

/**
 * 画布参考素材 → LL2 协议 content[] 与提示词编译（纯函数，便于单测）。
 *
 * 规则：
 * 1. 用户在「参数」里显式选了首帧/尾帧（且非多参考模式）：严格按所选首尾帧提交；不允许静默丢弃其他已连接参考图。
 * 2. 满足多参考条件（显式 reference_to_video / ≥3 张图 / 含参考视频或音频 / 2 张图且提示词引用了图片或宽高比差 >2%）：
 *    全部图片按 reference_image 提交，MiniMax-H3 自动把 @图片N / 图N 编译为 <Picture N>。
 * 3. 其余纯 1~2 张同比例图：1 张为首帧，2 张为首尾帧。
 */
export function buildLL2CanvasVideoSubmission(input: {
    model: LL2ConnectedVideoModel;
    prompt: string;
    images: readonly LL2CanvasResolvedImage[];
    videos?: readonly { url: string }[];
    audios?: readonly { url: string }[];
    videoEditOperation?: CanvasVideoEditOperation;
    videoStartFrameNodeId?: string;
    videoEndFrameNodeId?: string;
}): LL2CanvasVideoSubmission {
    const prompt = String(input.prompt || "").trim();
    const images = input.images.filter((item) => Boolean(item.url.trim()));
    const videos = (input.videos || []).filter((item) => Boolean(item.url.trim()));
    const audios = (input.audios || []).filter((item) => Boolean(item.url.trim()));
    const startId = input.videoStartFrameNodeId?.trim() || "";
    const endId = input.videoEndFrameNodeId?.trim() || "";
    const explicitReferenceMode = input.videoEditOperation === "reference_to_video";

    if (!images.length && !videos.length && !audios.length) {
        return { prompt, media: [], mode: "text", modeLabel: "文生视频", imageCount: 0, videoCount: 0, audioCount: 0 };
    }

    // 1. 显式指定了首帧/尾帧（非多参考模式）
    if (!explicitReferenceMode && (startId || endId)) {
        if (videos.length > 0 || audios.length > 0) {
            throw new Error("已选定首/尾帧时不能同时混用参考视频或参考音频；请在「参数」里切到多参考模式或清空首尾帧");
        }
        const startImage = startId ? images.find((item) => item.id === startId) : undefined;
        const endImage = endId ? images.find((item) => item.id === endId) : undefined;
        if (startId && !startImage) throw new Error("已配置的首帧参考图未连接或不可用，请重新选择后再生成");
        if (endId && !endImage) throw new Error("已配置的尾帧参考图未连接或不可用，请重新选择后再生成");
        if (startImage && endImage && startId === endId) throw new Error("首帧和尾帧不能选择同一张参考图");
        const chosenCount = (startImage ? 1 : 0) + (endImage ? 1 : 0);
        if (images.length > chosenCount) {
            throw new Error(`当前已连接 ${images.length} 张图，同时只选了${startImage && endImage ? "首尾帧" : startImage ? "首帧" : "尾帧"}；多参考与首尾帧不能混用，请在「参数」里切到多参考模式，或只保留首尾帧连线`);
        }
        const media: LL2MediaContent[] = [];
        if (startImage) media.push({ type: "image_url", image_url: { url: startImage.url }, role: "first_frame" });
        if (endImage) media.push({ type: "image_url", image_url: { url: endImage.url }, role: "last_frame" });
        const modeLabel = startImage && endImage ? "首尾帧 2 图" : startImage ? "首帧 1 图" : "尾帧 1 图";
        return { prompt, media, mode: "frames", modeLabel, imageCount: chosenCount, videoCount: 0, audioCount: 0 };
    }

    // 2. 多参考模式：显式全模态参考、带视频/音频、≥3 张图，或 2 张图带引用/不同比例（Vidu Q3 仅支持首尾帧，不强切）
    const isVidu = input.model.startsWith("viduq3-");
    const useMultiReference =
        !isVidu && (explicitReferenceMode || videos.length > 0 || audios.length > 0 || images.length >= 3 || (images.length === 2 && (hasExplicitImageReferenceInPrompt(prompt, images.length) || aspectRatiosDifferBeyond2Percent(images[0], images[1]))));

    if (useMultiReference) {
        const media: LL2MediaContent[] = [
            ...images.map((item): LL2MediaContent => ({ type: "image_url", image_url: { url: item.url }, role: "reference_image" })),
            ...videos.map((item): LL2MediaContent => ({ type: "video_url", video_url: { url: item.url }, role: "reference_video" })),
            ...audios.map((item): LL2MediaContent => ({ type: "audio_url", audio_url: { url: item.url }, role: "reference_audio" })),
        ];
        const compiledPrompt = input.model === "MiniMax-H3" ? compileH3MultiReferencePrompt(prompt, { images: images.length, videos: videos.length, audios: audios.length }) : prompt;
        const parts = [images.length ? `${images.length} 图` : "", videos.length ? `${videos.length} 视频` : "", audios.length ? `${audios.length} 音频` : ""].filter(Boolean);
        return {
            prompt: compiledPrompt,
            media,
            mode: "reference",
            modeLabel: `多参考 ${parts.join(" + ")}`,
            imageCount: images.length,
            videoCount: videos.length,
            audioCount: audios.length,
        };
    }

    // 3. 默认纯 1~2 张图：1 张首帧，2 张首尾帧
    const media: LL2MediaContent[] = images.map((item, index) => ({
        type: "image_url",
        image_url: { url: item.url },
        role: index === 0 ? "first_frame" : "last_frame",
    }));
    return {
        prompt,
        media,
        mode: "frames",
        modeLabel: images.length >= 2 ? "首尾帧 2 图" : "首帧 1 图",
        imageCount: images.length,
        videoCount: 0,
        audioCount: 0,
    };
}

async function resolveCanvasReferenceImageUrl(ref: ReferenceImage, index: number): Promise<string> {
    const direct = String(ref.dataUrl || ref.url || "").trim();
    if (direct.startsWith("data:image/") || /^https:\/\//i.test(direct)) return direct;
    try {
        const hydrated = (await imageToDataUrl(ref))?.trim() || "";
        if (hydrated.startsWith("data:image/") || /^https:\/\//i.test(hydrated)) return hydrated;
    } catch {
        // 下方统一抛出清晰提示，避免静默少传一张参考图。
    }
    throw new Error(`第 ${index + 1} 张参考图读取失败，请重新上传或重新连线后再生成`);
}

export async function runLL2CanvasVideo(input: {
    config: AiConfig;
    prompt: string;
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios?: ReferenceAudio[];
    videoEditOperation?: CanvasVideoEditOperation;
    videoStartFrameNodeId?: string;
    videoEndFrameNodeId?: string;
    signal?: AbortSignal;
    /** 给画布节点显示当前阶段，避免「LL2 已出片、画布还在转圈」时用户不知道在等什么。 */
    onStage?: (detail: string) => void;
    /** 回报实际提交的参考模式与张数，写入节点 ll2Submitted 便于排查。 */
    onSubmittedSummary?: (summary: string) => void;
    /** 持久化 LL2 任务号，页面刷新后可用于排查/恢复。 */
    onTaskId?: (taskId: string) => void;
    /** 持久化超分任务号；超分阶段刷新后按它续查，避免重复提交/重复扣费。 */
    onHdTaskId?: (taskId: string) => void;
}): Promise<LL2CanvasVideoResult> {
    const apiKey = useLL2Store.getState().apiKey.trim();
    if (!apiKey) throw new Error("先连接 LL2 Key 才能在画布里生成");
    const model = ll2BaseVideoModel(input.config.model) as LL2ConnectedVideoModel;
    if (!(LL2_CONNECTED_VIDEO_MODELS as readonly string[]).includes(model)) throw new Error(`${model} 不是 LL2 视频模型`);

    const resolvedImages = await Promise.all(
        input.referenceImages.map(async (ref, index) => ({
            id: ref.id,
            url: await resolveCanvasReferenceImageUrl(ref, index),
            width: ref.width,
            height: ref.height,
        })),
    );
    const resolvedVideos = input.referenceVideos.map((ref) => ({ url: String(ref.url || "").trim() })).filter((item) => Boolean(item.url));
    const resolvedAudios = (input.referenceAudios || []).map((ref) => ({ url: String(ref.url || "").trim() })).filter((item) => Boolean(item.url));

    const submission = buildLL2CanvasVideoSubmission({
        model,
        prompt: input.prompt,
        images: resolvedImages,
        videos: resolvedVideos,
        audios: resolvedAudios,
        videoEditOperation: input.videoEditOperation,
        videoStartFrameNodeId: input.videoStartFrameNodeId,
        videoEndFrameNodeId: input.videoEndFrameNodeId,
    });
    input.onSubmittedSummary?.(submission.modeLabel);

    const seconds = Number(input.config.videoSeconds) || 5;
    const generated = await ll2GenerateVideo(
        {
            apiKey,
            model,
            prompt: submission.prompt,
            seconds,
            resolution: input.config.vquality,
            ratio: input.config.size,
            media: submission.media,
            signal: input.signal,
            promptOptimizer: input.config.ll2PromptOptimizer === "1",
        },
        (progress) => {
            if (progress.taskId) input.onTaskId?.(progress.taskId);
            const status = String(progress.status || "").toLowerCase();
            const queued = status.includes("queued") || status.includes("pending");
            input.onStage?.(queued ? `排队中 · ${submission.modeLabel}` : `生成中（${submission.modeLabel}）· 已查询 ${progress.pollCount || 0} 次`);
        },
    );

    return finalizeLL2CanvasVideo(generated, {
        apiKey,
        upscaleTarget: String(input.config.ll2Upscale || ""),
        signal: input.signal,
        onStage: input.onStage,
        onHdTaskId: input.onHdTaskId,
    });
}

/** 刷新后恢复：按已保存的 LL2 taskId 继续查询，然后把成片按同样的落盘/超分规则写回节点。 */
export async function resumeLL2CanvasVideo(input: {
    model: string;
    taskId: string;
    prompt?: string;
    seconds?: number;
    resolution?: string;
    ratio?: string;
    upscaleTarget?: string;
    /** 已提交过的超分任务号；有就续查，没有才新建超分任务。 */
    hdTaskId?: string;
    signal?: AbortSignal;
    onStage?: (detail: string) => void;
    onHdTaskId?: (taskId: string) => void;
}): Promise<LL2CanvasVideoResult> {
    const apiKey = useLL2Store.getState().apiKey.trim();
    if (!apiKey) throw new Error("先连接 LL2 Key 才能恢复生成");
    const model = ll2BaseVideoModel(input.model) as LL2ConnectedVideoModel;
    if (!(LL2_CONNECTED_VIDEO_MODELS as readonly string[]).includes(model)) throw new Error(`${model} 不是 LL2 视频模型`);
    const generated = await ll2ResumeVideo(
        {
            apiKey,
            model,
            prompt: String(input.prompt || ""),
            seconds: Math.max(1, Number(input.seconds) || 4),
            resolution: String(input.resolution || (model === "MiniMax-H3" ? "768P" : "480P")),
            ratio: input.ratio,
            signal: input.signal,
        },
        input.taskId,
        (progress) => {
            const status = String(progress.status || "").toLowerCase();
            input.onStage?.(status.includes("queued") || status.includes("pending") ? "恢复中 · 排队" : `恢复中 · 已查询 ${progress.pollCount || 0} 次`);
        },
    );
    return finalizeLL2CanvasVideo(generated, { apiKey, upscaleTarget: input.upscaleTarget, hdTaskId: input.hdTaskId, signal: input.signal, onStage: input.onStage, onHdTaskId: input.onHdTaskId });
}

async function finalizeLL2CanvasVideo(
    generated: Awaited<ReturnType<typeof ll2GenerateVideo>>,
    options: { apiKey: string; upscaleTarget?: string; hdTaskId?: string; signal?: AbortSignal; onStage?: (detail: string) => void; onHdTaskId?: (taskId: string) => void },
): Promise<LL2CanvasVideoResult> {
    const { apiKey, upscaleTarget = "", hdTaskId = "", signal, onStage, onHdTaskId } = options;
    let blob: Blob | null = null;
    let finalUrl = generated.url;
    let finalResolution = generated.resolution;
    let finalSeconds = generated.seconds;

    // 超分只接受公网视频直链；需要 Bearer 的 artifact 不能作为 /hd/tasks 的输入。
    const canUpscale = Boolean(upscaleTarget) && !generated.requiresAuth && ll2UpscaleTargetsFor(generated.resolution).some((item) => item.id === upscaleTarget);
    if (canUpscale) {
        // 超分比生成更慢；这一步必须让用户看到，别让节点一直只显示「正在生成」。
        const hdRequest = { apiKey, videoUrl: generated.url, resolution: upscaleTarget as "1080p" | "2k" | "4k", duration: generated.seconds, signal };
        const reportHd = (progress: { taskId?: string; pollCount?: number }) => {
            if (progress.taskId && progress.taskId !== hdTaskId) onHdTaskId?.(progress.taskId);
            onStage?.(`正在超分 ${upscaleTarget.toUpperCase()} · 已查询 ${progress.pollCount || 0} 次`);
        };
        // 超分阶段刷新过：接着查原来的任务，别再新建一次（会重复扣费）。
        onStage?.(hdTaskId ? `正在恢复超分 ${upscaleTarget.toUpperCase()}` : `视频已生成，正在超分 ${upscaleTarget.toUpperCase()}（会更久一点）`);
        const hd = hdTaskId ? await ll2WaitHdTask(hdTaskId, hdRequest, reportHd) : await ll2RunHd(hdRequest, reportHd);
        onStage?.("超分完成，正在取回成片");
        blob = await ll2FetchHdBlob(hd.url, apiKey, signal);
        finalResolution = hd.resolution;
    } else if (generated.previewUrl) {
        try {
            blob = await fetch(generated.previewUrl, { signal }).then((response) => response.blob());
        } catch {
            blob = null;
        }
    } else if (!generated.requiresAuth) {
        // 公开直链只用来取首帧海报；COS 卡住/不支持 CORS 时不能把节点一直挂在生成中。
        onStage?.("生成完成，正在取回首帧");
        blob = await fetchBlobWithTimeout(finalUrl, 12000, signal);
    }

    // 公开直链（H3 / wan3）直接写远程地址：画布能播放，也不会出现「未同步」。
    // 只有需要 Bearer 的 artifact（seedance / vidu / vega）才落盘成本机/远端资源。
    const mustPersist = generated.requiresAuth || Boolean(canUpscale);
    if (blob && mustPersist) {
        const uploaded = await uploadMediaFile(blob, "ll2-canvas");
        const poster = await posterDataUrl(blob);
        return {
            content: uploaded.url,
            storageKey: uploaded.storageKey,
            posterUrl: poster?.dataUrl,
            seconds: uploaded.durationMs ? uploaded.durationMs / 1000 : finalSeconds,
            resolution: finalResolution,
            durationMs: uploaded.durationMs,
            width: uploaded.width || poster?.width,
            height: uploaded.height || poster?.height,
            bytes: uploaded.bytes,
            mimeType: uploaded.mimeType,
        };
    }

    let poster = blob ? await posterDataUrl(blob) : null;
    if (!poster && !generated.requiresAuth) {
        // 公开直链也尽量取一次首帧当海报；CORS 不通就退化成占位图，不影响播放。
        try {
            const posterBlob = await fetchBlobWithTimeout(finalUrl, 12000, signal);
            poster = posterBlob ? await posterDataUrl(posterBlob) : null;
        } catch {
            poster = null;
        }
    }
    return {
        content: finalUrl,
        seconds: finalSeconds,
        resolution: finalResolution,
        posterUrl: poster?.dataUrl,
        width: poster?.width,
        height: poster?.height,
        durationMs: poster?.durationMs,
        requiresAuth: false,
    };
}
async function fetchBlobWithTimeout(url: string, timeoutMs: number, signal?: AbortSignal): Promise<Blob | null> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    try {
        const response = await fetch(url, { signal: combined });
        if (!response.ok) return null;
        return await response.blob();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function posterDataUrl(blob: Blob): Promise<{ dataUrl: string; width?: number; height?: number; durationMs?: number } | null> {
    const objectUrl = URL.createObjectURL(blob);
    try {
        const captured = await captureVideoPoster(objectUrl, { maxWidth: 480, timeoutMs: 8000 });
        if (!captured.poster) return null;
        const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(new Error("读取视频首帧失败"));
            reader.readAsDataURL(captured.poster!);
        });
        return { dataUrl, width: captured.width, height: captured.height, durationMs: captured.durationMs };
    } catch {
        return null;
    } finally {
        URL.revokeObjectURL(objectUrl);
    }
}
