/**
 * Клиенты модели платформы под нейтральными именами: единственное место, где проект знает
 * имена её классов. Нужны сборке, чтобы поставить общий предел ответа.
 */
export {
  AnthropicModelGateway as PlatformModelGateway,
  AnthropicWebPageReader as PlatformWebPageReader,
  AnthropicWebSearch as PlatformWebSearch,
  GatewayImageReader as PlatformImageReader,
} from '@business-ai/adapters';
