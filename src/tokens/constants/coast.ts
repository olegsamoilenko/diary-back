import { AiModel } from 'src/users/types';

export const COAST_TOKEN = (
  model: AiModel,
): { input: number; output: number } => {
  switch (model) {
    case AiModel.GPT_IMAGE_2_5_FLARE:
      return { input: 5, output: 30 };
    case AiModel.QWEN_4_MAX:
      return { input: 1.5, output: 4.5 };
    case AiModel.GPT_6_1_TERRA:
      return { input: 1, output: 5 };
    case AiModel.GPT_6_LUNA:
      return { input: 0.1, output: 0.5 };
    case AiModel.QWEN_3_8_MAX:
      return { input: 1.65, output: 4.951 };
    case AiModel.GPT_5_6_TERRA:
      return { input: 3.0, output: 15.0 };
    case AiModel.GPT_5_6_LUNA:
      return { input: 0.3, output: 1.5 };
    case AiModel.GPT_5_4:
      return { input: 2.5, output: 15.0 };
    case AiModel.GPT_5_2:
      return { input: 1.75, output: 14.0 };
    case AiModel.GPT_5:
      return { input: 1.25, output: 10.0 };
    case AiModel.GPT_5_MINI:
      return { input: 0.25, output: 2.0 };
    case AiModel.GPT_4_1:
      return { input: 2.0, output: 8.0 };
    case AiModel.GPT_4_O:
      return { input: 2.5, output: 10.0 };
    case AiModel.TEXT_EMBEDDING_3_SMALL:
      return { input: 0.02, output: 0 };
    case AiModel.CLAUDE_SONNET_4_6:
      return { input: 3.0, output: 15.0 };
    case AiModel.CLAUDE_OPUS_5:
    case AiModel.CLAUDE_OPUS_4_7:
      return { input: 5.0, output: 25.0 };
    case AiModel.CLAUDE_SONNET_4_5:
      return { input: 3.0, output: 15.0 };
    case AiModel.CLAUDE_OPUS_4_5:
      return { input: 5.0, output: 25.0 };
    case AiModel.CLAUDE_HAIKU_4_5:
      return { input: 1.0, output: 5.0 };
    default:
      return { input: 3.0, output: 15.0 };
  }
};
