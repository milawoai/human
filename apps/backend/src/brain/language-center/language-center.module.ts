import { Module } from '@nestjs/common';
import { ModelConfigService } from './model-config.service';
import { PiModelRegistryService } from './pi-model-registry.service';
import { LlmService } from './llm.service';
import { ProviderAuthService } from './provider-auth.service';
import { ModelConfigAdminService } from './model-config-admin.service';

@Module({
  providers: [
    ModelConfigService,
    PiModelRegistryService,
    ProviderAuthService,
    LlmService,
    ModelConfigAdminService,
  ],
  exports: [
    ModelConfigService,
    PiModelRegistryService,
    ProviderAuthService,
    LlmService,
    ModelConfigAdminService,
  ],
})
export class BrainLanguageCenterModule {}
