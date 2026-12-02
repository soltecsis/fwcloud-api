import * as fs from 'fs-extra';
import path from 'path';
import { Service } from '../../fonaments/services/service';

export type PolicyScriptRetentionConfig = {
  value: number;
  unit: 'days' | 'months' | 'years';
};

export class PolicyScriptRetentionService extends Service {
  private get configFile(): string {
    return path.join(this._app.config.get('policy.script_retention.data_dir'), 'config.json');
  }

  public async getConfig(): Promise<PolicyScriptRetentionConfig> {
    try {
      return await fs.readJson(this.configFile);
    } catch (error) {
      if (error.code === 'ENOENT') return { value: 1, unit: 'years' };
      throw error;
    }
  }

  public async updateConfig(
    config: PolicyScriptRetentionConfig,
  ): Promise<PolicyScriptRetentionConfig> {
    await fs.ensureDir(path.dirname(this.configFile));
    await fs.writeJson(this.configFile, config);
    return config;
  }
}
