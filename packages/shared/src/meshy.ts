/** Only these contributions may be exposed by the built-in connection.
 * Presence and input schemas are negotiated with the selected Meshy region. */
export const meshyActions = {
  get_balance: "查询余额、实时价格和下载额度",
  get_account: "查询账户方案和模型权限",
  list_tasks: "列出最近任务",
  get_task: "查询任务进度与结果",
  text_to_3d_preview: "从文字生成 3D 白模",
  text_to_3d_refine: "细化白模并添加贴图",
  image_to_3d: "从单张图片生成 3D 模型",
  multi_image_to_3d: "从多角度图片生成 3D 模型",
  texture_model: "生成或重绘模型贴图",
  remesh_model: "重建拓扑并调整面数",
  resize_model: "调整模型尺寸",
  text_to_image: "从文字生成参考图",
  image_to_image: "根据图片生成参考图",
  image_to_relief: "从照片生成浮雕",
  check_rigging: "检查模型能否绑定骨骼",
  rig_model: "绑定角色骨骼",
  list_animations: "浏览可用动画",
  animate_model: "为角色添加动画",
  text_to_motion: "从文字生成动作",
  video_to_motion: "从视频提取动作",
  create_upload: "上传工作区图片或模型",
  download_model: "下载模型到工作区",
} as const;

export const meshyFormats = ["glb", "fbx", "obj", "usdz", "stl", "3mf", "blend"] as const;
