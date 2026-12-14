import { AbstractApplication } from '../../fonaments/abstract-application';
import { ServiceBound, ServiceContainer } from '../../fonaments/services/service-container';
import { ServiceProvider } from '../../fonaments/services/service-provider';
import { PolicyScriptRetentionService } from './policy-script-retention.service';

export class PolicyScriptRetentionServiceProvider extends ServiceProvider {
  public register(serviceContainer: ServiceContainer): ServiceBound {
    return serviceContainer.singleton(
      PolicyScriptRetentionService.name,
      (app: AbstractApplication) => {
        return PolicyScriptRetentionService.make(app);
      },
    );
  }
}
