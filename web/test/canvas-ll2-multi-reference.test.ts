import { describe, expect, test } from "bun:test";

import { buildNodeGenerationContext } from "@/components/canvas/canvas-node-generation";
import { buildLL2CanvasVideoSubmission, compileH3MultiReferencePrompt } from "@/pages/canvas/canvas-ll2-video-execution";
import { ll2VideoAdapter } from "@/services/ll2/ll2-video-adapters";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

const IMG_A = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
const IMG_B = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD";
const IMG_C = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAv";

function imageNode(id: string, title: string, dataUrl: string): CanvasNodeData {
    return {
        id,
        type: CanvasNodeType.Image,
        title,
        position: { x: 0, y: 0 },
        width: 300,
        height: 200,
        metadata: { content: dataUrl, mimeType: "image/png", status: "success" },
    };
}

function videoNode(id: string, prompt: string): CanvasNodeData {
    return {
        id,
        type: CanvasNodeType.Video,
        title: "视频节点",
        position: { x: 400, y: 0 },
        width: 320,
        height: 220,
        metadata: { prompt, composerContent: prompt, status: "idle", generationMode: "video" },
    };
}

describe("画布多参考图 → LL2 H3 协议编译", () => {
    test("画布连 3 张图并使用 @图片1/@图片2/@图片3：全部按 reference_image 提交且转为 <Picture N>", () => {
        const nodes: CanvasNodeData[] = [imageNode("img-1", "角色", IMG_A), imageNode("img-2", "服装", IMG_B), imageNode("img-3", "街景", IMG_C), videoNode("vid-1", "@图片1 穿着 @图片2 走在 @图片3 的街道上")];
        const connections: CanvasConnection[] = [
            { id: "c1", fromNodeId: "img-1", toNodeId: "vid-1" },
            { id: "c2", fromNodeId: "img-2", toNodeId: "vid-1" },
            { id: "c3", fromNodeId: "img-3", toNodeId: "vid-1" },
        ];
        const context = buildNodeGenerationContext("vid-1", nodes, connections, "@图片1 穿着 @图片2 走在 @图片3 的街道上", [], true);
        expect(context.referenceImages).toHaveLength(3);

        const submission = buildLL2CanvasVideoSubmission({
            model: "MiniMax-H3",
            prompt: context.prompt,
            images: context.referenceImages.map((item) => ({ id: item.id, url: item.dataUrl })),
        });

        expect(submission.mode).toBe("reference");
        expect(submission.modeLabel).toBe("多参考 3 图");
        expect(submission.prompt).toBe("<Picture 1> 穿着 <Picture 2> 走在 <Picture 3> 的街道上");
        expect(submission.media).toEqual([
            { type: "image_url", image_url: { url: IMG_A }, role: "reference_image" },
            { type: "image_url", image_url: { url: IMG_B }, role: "reference_image" },
            { type: "image_url", image_url: { url: IMG_C }, role: "reference_image" },
        ]);

        const payload = ll2VideoAdapter("MiniMax-H3").buildCreatePayload({
            model: "MiniMax-H3",
            prompt: submission.prompt,
            seconds: 5,
            resolution: "768P",
            ratio: "16:9",
            media: submission.media,
        });
        expect(payload.content).toHaveLength(4);
        expect(payload.content[0]).toEqual({ type: "text", text: "<Picture 1> 穿着 <Picture 2> 走在 <Picture 3> 的街道上" });
        expect(payload.content.slice(1).map((item: { role: string }) => item.role)).toEqual(["reference_image", "reference_image", "reference_image"]);
    });

    test("画布连 2 张图且提示词引用了 @图片1/@图片2：走多参考而非强行首尾帧", () => {
        const submission = buildLL2CanvasVideoSubmission({
            model: "MiniMax-H3",
            prompt: "@图片1 走进 @图片2 的咖啡店",
            images: [
                { id: "img-1", url: IMG_A, width: 1280, height: 720 },
                { id: "img-2", url: IMG_B, width: 1280, height: 720 },
            ],
        });
        expect(submission.mode).toBe("reference");
        expect(submission.prompt).toBe("<Picture 1> 走进 <Picture 2> 的咖啡店");
        expect(submission.media.map((item) => item.role)).toEqual(["reference_image", "reference_image"]);
    });

    test("画布连 2 张图且切到全模态参考（未写 @图片N）：走多参考并自动补齐 <Picture 1>/<Picture 2> 绑定", () => {
        const submission = buildLL2CanvasVideoSubmission({
            model: "MiniMax-H3",
            prompt: "少女穿着外套在雨夜走路",
            images: [
                { id: "img-1", url: IMG_A, width: 1280, height: 720 },
                { id: "img-2", url: IMG_B, width: 1280, height: 720 },
            ],
            videoEditOperation: "reference_to_video",
        });
        expect(submission.mode).toBe("reference");
        expect(submission.prompt).toBe("结合 <Picture 1>、<Picture 2> 生成：少女穿着外套在雨夜走路");
        expect(submission.media.map((item) => item.role)).toEqual(["reference_image", "reference_image"]);
    });

    test("画布连 2 张宽高比差异超过 2% 的图（未选首尾帧）：自动走多参考避免 H3 首尾帧比例报错", () => {
        const submission = buildLL2CanvasVideoSubmission({
            model: "MiniMax-H3",
            prompt: "人物站在房间里转身微笑",
            images: [
                { id: "img-1", url: IMG_A, width: 768, height: 1024 },
                { id: "img-2", url: IMG_B, width: 1344, height: 768 },
            ],
        });
        expect(submission.mode).toBe("reference");
        expect(submission.media.map((item) => item.role)).toEqual(["reference_image", "reference_image"]);
        expect(submission.prompt).toContain("<Picture 1>");
        expect(submission.prompt).toContain("<Picture 2>");
    });

    test("画布连 2 张同比例图且未引用 @图片N、未切多参考：保留首尾帧语义", () => {
        const submission = buildLL2CanvasVideoSubmission({
            model: "MiniMax-H3",
            prompt: "镜头平滑过渡到夜景",
            images: [
                { id: "img-1", url: IMG_A, width: 1280, height: 720 },
                { id: "img-2", url: IMG_B, width: 1280, height: 720 },
            ],
        });
        expect(submission.mode).toBe("frames");
        expect(submission.modeLabel).toBe("首尾帧 2 图");
        expect(submission.media.map((item) => item.role)).toEqual(["first_frame", "last_frame"]);
    });

    test("显式选定首帧和尾帧时按指定节点顺序提交；连了多余图时明确报错不静默丢图", () => {
        const swapped = buildLL2CanvasVideoSubmission({
            model: "MiniMax-H3",
            prompt: "日出变日落",
            images: [
                { id: "img-1", url: IMG_A },
                { id: "img-2", url: IMG_B },
            ],
            videoStartFrameNodeId: "img-2",
            videoEndFrameNodeId: "img-1",
        });
        expect(swapped.media).toEqual([
            { type: "image_url", image_url: { url: IMG_B }, role: "first_frame" },
            { type: "image_url", image_url: { url: IMG_A }, role: "last_frame" },
        ]);

        expect(() =>
            buildLL2CanvasVideoSubmission({
                model: "MiniMax-H3",
                prompt: "测试混用",
                images: [
                    { id: "img-1", url: IMG_A },
                    { id: "img-2", url: IMG_B },
                    { id: "img-3", url: IMG_C },
                ],
                videoStartFrameNodeId: "img-1",
            }),
        ).toThrow("多参考与首尾帧不能混用");
    });

    test("H3 多参考提示词替换：支持中文 图N/图片N/参考图N，不误伤地图1/构图2/截图3，补齐遗漏图", () => {
        expect(compileH3MultiReferencePrompt("让图1的角色在图片2里拿着参考图3，背景有地图1和构图2", { images: 3, videos: 0, audios: 0 })).toBe("让<Picture 1>的角色在<Picture 2>里拿着<Picture 3>，背景有地图1和构图2");
        expect(compileH3MultiReferencePrompt("@图片1 跟着 @视频1 跳舞，配乐 @音频1", { images: 2, videos: 1, audios: 1 })).toBe("<Picture 1> 跟着 <Video 1> 跳舞，配乐 <Audio 1>，同时参考 <Picture 2>");
    });

    test("万相 3.0 与 Seedance 多参考同样发送全部 reference_image 且不改写为 H3 的 <Picture N>", () => {
        const wan = buildLL2CanvasVideoSubmission({
            model: "wan3.0-video",
            prompt: "@图片1 穿着 @图片2 走路",
            images: [
                { id: "img-1", url: IMG_A },
                { id: "img-2", url: IMG_B },
            ],
        });
        expect(wan.mode).toBe("reference");
        expect(wan.prompt).toBe("@图片1 穿着 @图片2 走路");
        expect(wan.media.map((item) => item.role)).toEqual(["reference_image", "reference_image"]);
    });
});
