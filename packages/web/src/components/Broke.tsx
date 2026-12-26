import { Component, type ReactNode } from 'react';

/**
 * What is shown when a screen breaks.
 *
 * Without it React takes the whole page away and leaves it white, with
 * nothing to press. It happens for a mistake in the code, and also after an
 * update: a tab opened before it asks for a file that is no longer there.
 * A reload fixes that one. If the same screen breaks again, the other button
 * leaves it: the saved place would bring a reload straight back to it.
 */
export class Broke extends Component<{ children: ReactNode; onLeave(): void }, { broke: boolean }> {
  state = { broke: false };

  static getDerivedStateFromError() {
    return { broke: true };
  }

  render() {
    if (!this.state.broke) return this.props.children;
    return (
      <div className="page">
        <div className="wrap">
          <div className="card" role="alert">
            <h2>This page could not be shown</h2>
            <p className="sub" style={{ margin: '6px 0 16px' }}>
              What you saved is still there. Reload the page to carry on. If this comes up again, go to the start.
            </p>
            <div className="formactions">
              <button className="btn" onClick={() => window.location.reload()}>Reload the page</button>
              <button className="btn plain" onClick={this.props.onLeave}>Go to the start</button>
            </div>
          </div>
        </div>
      </div>
    );
  }
}
